/* global document */
import console from "node:console";
import { isIP } from "node:net";
import process from "node:process";
import { URL } from "node:url";
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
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
  const [alice, bob] = await Promise.all([aliceProfile.newPage(), bobProfile.newPage()]);
  const errors = [];
  for (const page of [alice, bob]) page.on("pageerror", (error) => { errors.push(error.message); });
  const open = async (page, passphrase) => {
    await page.getByLabel("Vault passphrase").fill(passphrase);
    await page.getByRole("button", { name: "Open vault" }).click();
    await page.getByRole("status").filter({ hasText: "Connected" }).waitFor({ timeout: 15_000 });
  };
  const alicePassword = "disposable-browser-profile-A";
  const bobPassword = "disposable-browser-profile-B";
  await Promise.all([alice.goto(origin), bob.goto(origin)]);
  await Promise.all([open(alice, alicePassword), open(bob, bobPassword)]);

  const invite = async (page) => {
    await page.getByText("Share an invite", { exact: true }).click();
    await page.getByRole("button", { name: "Create invite" }).click();
    const field = page.getByLabel("Your invite URI");
    await page.waitForFunction(() => !!document.querySelector("#invite-output")?.value);
    return field.inputValue();
  };
  const [aliceInvite, bobInvite] = await Promise.all([invite(alice), invite(bob)]);
  assert.notEqual(aliceInvite, bobInvite);
  const accept = async (page, name, uri) => {
    await page.getByText("Add a contact", { exact: true }).click();
    await page.getByLabel("Contact name").fill(name);
    await page.getByLabel("Invite URI", { exact: true }).fill(uri);
    await page.getByRole("button", { name: "Accept invite" }).click();
    await page.getByRole("heading", { name, exact: true }).waitFor();
  };
  await Promise.all([accept(alice, "Bob", bobInvite), accept(bob, "Alice", aliceInvite)]);

  const send = async (from, to, text) => {
    await from.getByRole("textbox", { name: "Message", exact: true }).fill(text);
    await from.getByRole("button", { name: "Send", exact: true }).click();
    await to.getByRole("list", { name: "Messages" }).getByText(text, { exact: true }).waitFor();
  };
  await send(alice, bob, "Hello from Alice’s browser");
  console.log("PASS: Alice → Bob via HTTPS directory and WSS relay");

  await bob.reload();
  await bob.getByLabel("Vault passphrase").fill("disposable-incorrect-password");
  await bob.getByRole("button", { name: "Open vault" }).click();
  await bob.getByRole("alert").waitFor({ timeout: 10_000 });
  await open(bob, bobPassword);
  assert.equal(await bob.getByRole("combobox", { name: "Conversation" }).inputValue(), "Alice");
  await send(bob, alice, "Bob replied after reopening his vault");
  console.log("PASS: Bob → Alice after reload; wrong vault passphrase rejected and contacts restored");
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
