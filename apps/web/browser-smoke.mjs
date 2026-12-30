import console from "node:console";
import { isIP } from "node:net";
import process from "node:process";
import { URL } from "node:url";
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { chromium } from "playwright-core";

const origin = process.env.ORBIT_RELAY_ORIGIN;
const executablePath = process.env.ORBIT_BROWSER_PATH;
const testCertificate = process.env.ORBIT_BROWSER_TEST_CERT;
if (!origin || !executablePath) throw new Error("Set ORBIT_RELAY_ORIGIN and ORBIT_BROWSER_PATH");

const args = [];
if (process.env.ORBIT_BROWSER_NO_SANDBOX === "1") args.push("--no-sandbox");
if (testCertificate) {
  const cert = new X509Certificate(await readFile(testCertificate));
  const name = new URL(origin).hostname;
  if (!(isIP(name) ? cert.checkIP(name) : cert.checkHost(name)) || !cert.verify(cert.publicKey)) {
    throw new Error("Browser smoke test requires a self-signed certificate for the relay host");
  }
  const spki = cert.publicKey.export({ type: "spki", format: "der" });
  args.push(`--ignore-certificate-errors-spki-list=${createHash("sha256").update(spki).digest("base64")}`);
}

const browser = await chromium.launch({ executablePath, args, headless: true });
try {
  const [aliceProfile, bobProfile] = await Promise.all([browser.newContext(), browser.newContext()]);
  let alice = await aliceProfile.newPage();
  const bob = await bobProfile.newPage();
  const errors = [];
  for (const page of [alice, bob]) page.on("pageerror", (error) => { errors.push(error.message); });
  const open = async (page, passphrase) => {
    await page.getByLabel("Vault passphrase").fill(passphrase);
    await page.getByRole("button", { name: "Open vault" }).click();
    await page.getByRole("status").filter({ hasText: "Connected" }).waitFor({ timeout: 15_000 });
  };
  const alicePassword = "disposable-browser-profile-A";
  const bobPassword = "disposable-browser-profile-B";
  const navigations = [];
  const bundleFetches = new Map([[alice, 0], [bob, 0]]);
  for (const page of [alice, bob]) {
    page.on("request", (request) => {
      if (request.isNavigationRequest()) navigations.push(request.url());
      if (new URL(request.url()).pathname.startsWith("/v1/directory/bundle/")) {
        bundleFetches.set(page, (bundleFetches.get(page) ?? 0) + 1);
      }
    });
  }
  await alice.goto(origin);
  await open(alice, alicePassword);

  const invite = async (page, name) => {
    await page.getByLabel("Your name on the invite").fill(name);
    await page.getByRole("button", { name: "Create invite link" }).click();
    await page.getByRole("region", { name: "Your invitation" }).waitFor();
    const link = await page.getByLabel("Your invite link").inputValue();
    const fingerprint = await page.locator("#own-fingerprint").textContent();
    assert.ok(fingerprint?.trim());
    assert.equal(new URL(link).search, "");
    assert.ok(new URL(link).hash.startsWith("#invite="));
    return { link, fingerprint };
  };

  await alice.getByText("Share an invite", { exact: true }).click();
  const aliceInvite = await invite(alice, "Alice");
  const acceptLink = async (page, passphrase, issuedInvite, name) => {
    const before = bundleFetches.get(page);
    await page.goto(issuedInvite.link);
    if (passphrase) {
      await page.getByText("Open your vault to review the invitation.").waitFor();
      assert.equal(new URL(page.url()).hash, "");
      await open(page, passphrase);
    }
    await page.getByText(`Name on the invite: ${name}`).waitFor();
    assert.equal(new URL(page.url()).hash, "");
    assert.equal(await page.locator("#invite-fingerprint").textContent(), issuedInvite.fingerprint);
    const add = page.getByRole("button", { name: "Add verified contact" });
    assert.equal(await add.isDisabled(), true);
    const field = page.getByLabel("Fingerprint from the sender");
    await field.fill("0000");
    await page.getByText("Fingerprints do not match", { exact: true }).waitFor();
    assert.equal(await add.isDisabled(), true);
    assert.equal(bundleFetches.get(page), before);
    await field.fill(issuedInvite.fingerprint.toLowerCase());
    await page.getByText("Fingerprints match", { exact: true }).waitFor();
    await add.click();
    await page.getByRole("heading", { name, exact: true }).waitFor();
    assert.equal(bundleFetches.get(page), (before ?? 0) + 1);
  };

  await acceptLink(bob, bobPassword, aliceInvite, "Alice");
  await bob.getByRole("button", { name: "Share a return invite" }).click();
  const bobInvite = await invite(bob, "Bob");
  await acceptLink(alice, undefined, bobInvite, "Bob");
  assert.ok(navigations.length >= 2);
  assert.ok(navigations.every((url) => !new URL(url).search && !new URL(url).hash));
  console.log("PASS: both invite links opened without sending their fragments; mismatched fingerprints blocked approval");
  const send = async (page, text) => {
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
  };
  const message = (page, text) => page.getByRole("list", { name: "Messages" }).getByRole("listitem").filter({ hasText: text });
  const connection = (page, text) => page.locator("#status").filter({ hasText: text });
  await bobProfile.setOffline(true);
  await aliceProfile.setOffline(true);
  await Promise.all([connection(alice, "Offline").waitFor(), connection(bob, "Offline").waitFor()]);

  const first = "Hello from Alice’s browser";
  await send(alice, first);
  await message(alice, first).getByText("Queued", { exact: true }).waitFor();
  assert.equal(await message(bob, first).count(), 0);
  await aliceProfile.setOffline(false);
  await connection(alice, "Connected").waitFor();
  await message(alice, first).getByText("Accepted by relay", { exact: true }).waitFor();
  assert.equal(await message(alice, first).getByText("Delivered", { exact: true }).count(), 0);

  await bobProfile.setOffline(false);
  await connection(bob, "Connected").waitFor();
  await message(bob, first).waitFor();
  await message(alice, first).getByText("Delivered", { exact: true }).waitFor();
  assert.equal(await message(bob, first).count(), 1);
  console.log("PASS: queued offline → accepted with Bob offline → delivered after Bob reconnects");
  await bob.reload();
  await bob.getByLabel("Vault passphrase").fill("disposable-incorrect-password");
  await bob.getByRole("button", { name: "Open vault" }).click();
  await bob.getByRole("alert").waitFor({ timeout: 10_000 });
  await open(bob, bobPassword);
  assert.equal(await bob.getByRole("combobox", { name: "Conversation" }).inputValue(), "Alice");
  const reply = "Bob replied after reopening his vault";
  await send(bob, reply);
  await message(alice, reply).waitFor();
  await message(bob, reply).getByText("Delivered", { exact: true }).waitFor();
  console.log("PASS: Bob → Alice after reload; wrong vault passphrase rejected and contacts restored");
  await bob.getByRole("checkbox", { name: "Send delivery confirmations" }).uncheck();
  const noReceipt = "Accepted even with delivery confirmations off";
  await send(alice, noReceipt);
  await message(bob, noReceipt).waitFor();
  await message(alice, noReceipt).getByText("Accepted by relay", { exact: true }).waitFor();
  assert.equal(await message(alice, noReceipt).getByText("Delivered", { exact: true }).count(), 0);
  console.log("PASS: with receipt sharing off, sender remains at Accepted");

  // Recovery must start a fresh session, even when the relay still holds old ciphertext.
  await alice.getByText("Back up this vault", { exact: true }).click();
  const backupPassword = "disposable-profile-backup-passphrase";
  await alice.getByLabel("Passphrase for this backup", { exact: true }).fill(backupPassword);
  await alice.getByLabel("Confirm backup passphrase").fill(backupPassword);
  const downloading = alice.waitForEvent("download");
  await alice.getByRole("button", { name: "Download encrypted backup" }).click();
  const download = await downloading;
  const encryptedBackup = await readFile(await download.path());
  assert.equal(download.suggestedFilename(), "orbit-vault.orbitbackup");

  const clearing = await aliceProfile.newCDPSession(alice);
  await clearing.send("Storage.clearDataForOrigin", { origin: new URL(origin).origin, storageTypes: "all" });
  await alice.close();
  const oldCiphertext = "Queued for Alice before her restore";
  await send(bob, oldCiphertext);
  await message(bob, oldCiphertext).getByText("Accepted by relay", { exact: true }).waitFor();

  alice = await aliceProfile.newPage();
  alice.on("pageerror", (error) => { errors.push(error.message); });
  await alice.goto(origin);
  await alice.getByText("Restore from a backup", { exact: true }).click();
  const restore = async (buffer, password) => {
    await alice.getByLabel("Orbit backup file").setInputFiles({
      name: "orbit-vault.orbitbackup", mimeType: "application/octet-stream", buffer,
    });
    await alice.getByLabel("Backup passphrase", { exact: true }).fill(password);
    await alice.getByRole("button", { name: "Restore vault" }).click();
  };

  const tampered = Buffer.from(encryptedBackup);
  tampered[tampered.length - 1] ^= 1;
  await restore(tampered, backupPassword);
  await alice.getByRole("alert").filter({ hasText: "Wrong backup passphrase or damaged backup file" }).waitFor();
  await restore(encryptedBackup, "wrong-disposable-backup-password");
  await alice.getByRole("alert").filter({ hasText: "Wrong backup passphrase or damaged backup file" }).waitFor();
  await restore(encryptedBackup, backupPassword);
  await connection(alice, "Connected").waitFor();
  await alice.getByText("Vault restored. Send a fresh message to reopen a conversation.").waitFor();
  assert.equal(await alice.getByRole("combobox", { name: "Conversation" }).inputValue(), "Bob");
  assert.equal(await message(alice, oldCiphertext).count(), 0);
  await alice.getByText("Share an invite", { exact: true }).click();
  assert.equal((await invite(alice, "Alice")).fingerprint, aliceInvite.fingerprint);

  await bob.getByRole("checkbox", { name: "Send delivery confirmations" }).check();
  const recoveredText = "Alice sent a fresh message after recovery";
  await send(alice, recoveredText);
  await message(bob, recoveredText).waitFor();
  await message(alice, recoveredText).getByText("Delivered", { exact: true }).waitFor();
  const recoveredReply = "Bob replied to Alice's recovered profile";
  await send(bob, recoveredReply);
  await message(alice, recoveredReply).waitFor();
  console.log("PASS: cleared browser data; rejected tampering and wrong passphrase; restored fingerprint, contact, and two-way messaging");

  const otherBobTab = await bobProfile.newPage();
  await otherBobTab.goto(origin);
  await open(otherBobTab, bobPassword);
  await connection(bob, "Opened in another tab").waitFor();
  await otherBobTab.close();
  assert.equal(await connection(bob, "Opened in another tab").count(), 1);
  console.log("PASS: superseded tab does not reconnect automatically");
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
