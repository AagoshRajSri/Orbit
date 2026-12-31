#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { stdin, stdout } from "node:process";
import { bytesToHex, hexToBytes, randomBytes } from "@orbit/core";
import { FileTier1SecretStore, HttpDirectoryClient, OrbitClient, type ReceivedTextMessage } from "@orbit/client-sdk";

const usage = "Usage: orbit <init|invite|accept CONTACT|send CONTACT|receive|flush>";

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

async function readInput(): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stdin as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > 65_534) throw new Error("Standard input is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function run(args: readonly string[]): Promise<void> {
  const [command, contact] = args;
  if (!command || command === "--help" || command === "-h") {
    stdout.write(`${usage}\n`);
    return;
  }
  if (!["init", "invite", "accept", "send", "receive", "flush"].includes(command) ||
      (command === "accept" || command === "send" ? args.length !== 2 || !contact?.trim() : args.length !== 1)) {
    throw new Error(usage);
  }

  const origin = required(process.env["ORBIT_RELAY_ORIGIN"], "ORBIT_RELAY_ORIGIN");
  const path = required(process.env["ORBIT_VAULT_FILE"], "ORBIT_VAULT_FILE");
  const keyHex = required(process.env["ORBIT_VAULT_KEY"], "ORBIT_VAULT_KEY");
  if (!/^[0-9a-f]{64}$/i.test(keyHex)) throw new Error("ORBIT_VAULT_KEY must be a 32-byte hex key");
  const key = hexToBytes(keyHex);
  const store = await FileTier1SecretStore.open(path, key).finally(() => { key.fill(0); });
  const caFile = process.env["ORBIT_TLS_CA_FILE"];
  const tlsCa = caFile ? await readFile(caFile) : undefined;
  const directory = new HttpDirectoryClient({ origin, store, ...(tlsCa ? { tlsCa } : {}) });
  const relayUrl = new URL(origin);
  relayUrl.protocol = "wss:";
  const makeClient = (onMessage?: (message: ReceivedTextMessage) => void) => new OrbitClient({
    relayUrl: relayUrl.origin, relayOrigin: origin, store, directory,
    ...(tlsCa ? { tlsCa } : {}), ...(onMessage ? { onMessage } : {}),
  });
  const client = makeClient();

  switch (command) {
    case "init": {
      if (await store.getIdentity()) throw new Error("This vault already contains an account");
      const { identity } = await client.initNewAccount();
      stdout.write(`${bytesToHex(identity.inboxId)}\n`);
      break;
    }
    case "invite": {
      const token = randomBytes(32);
      await directory.issueDeliveryToken(token);
      stdout.write(`${await client.createInvite(token)}\n`);
      break;
    }
    case "accept":
      await client.acceptInvite(required(contact, "CONTACT"), (await readInput()).trim());
      break;
    case "send": {
      const text = (await readInput()).replace(/\r?\n$/, "");
      if (!text) throw new Error("Provide a message on standard input");
      await client.sendText(required(contact, "CONTACT"), text);
      if ((await store.listOutbox()).length) throw new Error("Some outgoing messages remain queued. Retry with flush");
      break;
    }
    case "flush":
      await client.flushOutbox();
      if ((await store.listOutbox()).length) throw new Error("Some outgoing messages remain queued");
      break;
    case "receive": {
      let received!: (message: ReceivedTextMessage) => void;
      const message = new Promise<ReceivedTextMessage>((resolve) => { received = resolve; });
      const receiver = makeClient(received);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadline = new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => { reject(new Error("No message received within 15 seconds")); }, 15_000);
        });
        await Promise.race([receiver.connectOwner(), deadline]);
        const result = await Promise.race([message, deadline]);
        stdout.write(`${JSON.stringify({ from: result.fromContactId, text: result.text })}\n`);
      } finally {
        clearTimeout(timeout);
        receiver.disconnectOwner();
      }
      break;
    }
  }
}

void run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Orbit command failed");
  process.exitCode = 1;
});
