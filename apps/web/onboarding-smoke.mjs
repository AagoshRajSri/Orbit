import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import process from "node:process";
import console from "node:console";
import { URL } from "node:url";
import { chromium } from "playwright-core";

const origin = process.env.ORBIT_RELAY_ORIGIN;
const executablePath = process.env.ORBIT_BROWSER_PATH;
if (!origin || !executablePath) throw new Error("Set ORBIT_RELAY_ORIGIN and ORBIT_BROWSER_PATH");
const args = [];
if (process.env.ORBIT_BROWSER_TEST_CERT) {
  const cert = new X509Certificate(await readFile(process.env.ORBIT_BROWSER_TEST_CERT));
  if (!cert.checkHost(new URL(origin).hostname) || !cert.verify(cert.publicKey)) throw new Error("Incorrect test certificate");
  const pin = createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("base64");
  args.push("--ignore-certificate-errors-spki-list=" + pin);
}
const browser = await chromium.launch({ executablePath, args });
try {
  const page = await browser.newPage();
  const session = await page.context().newCDPSession(page);
  await session.send("WebAuthn.enable");
  await session.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, hasPrf: true,
  } });
  await page.goto(origin);
  await page.getByLabel("What should friends call you?").fill("Luna");
  await page.getByRole("radio", {name:"Sage"}).check();
  await page.getByRole("button", { name: "Get started with a passkey" }).click();
  await page.locator("#chats-title:visible").waitFor();
  await page.getByRole("button", { name: "Save your recovery file" }).click();
  const recoveryCode = "test only backup password";
  await page.locator("#backup-password").fill(recoveryCode);
  await page.locator("#backup-confirmation").fill(recoveryCode);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download encrypted backup" }).click();
  const backup = await readFile(await (await download).path());
  assert.ok(!backup.includes("Luna"));
  await page.reload();
  await page.getByRole("button", { name: "Unlock Orbit" }).click();
  await page.locator("#chats-title:visible").waitFor();
  await page.locator("#home-button").click();
  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await page.locator("html.dark:not(.switching)").waitFor();
  await page.getByRole("button", { name: "New chat" }).click();
  assert.equal(await page.getByRole("link",{name:"Direct chat"}).getAttribute("href"), "orbit-direct://pair");
  assert.equal(await page.locator("#display-name").inputValue(), "Luna");
  await page.getByRole("button", { name: "Create invite link" }).click();
  await page.getByText("Show invite QR code").click();
  await page.waitForFunction(() => globalThis.document.querySelector("#invite-qr").height > 150);
  const fingerprint = await page.locator("#own-fingerprint").inputValue();
  assert.ok(fingerprint);
  const invite = await page.locator("#invite-output").inputValue();
  if (process.env.ORBIT_TEST_QR_IMAGE) await page.locator("#invite-qr").screenshot({ path: process.env.ORBIT_TEST_QR_IMAGE });
  const review = await browser.newPage();
  await review.goto(invite);
  await review.locator("#invite-pending:visible").waitFor();
  await review.close();
  const fresh = await browser.newPage({viewport:{width:390,height:844}});
  await fresh.goto(origin);
  await fresh.getByText("Restore from a backup").click();
  await fresh.locator("#backup-file").setInputFiles({ name:"recovery.orbitbackup",mimeType:"application/octet-stream",buffer:Buffer.from(backup) });
  await fresh.locator("#restore-password").fill("incorrect disposable secret");
  await fresh.getByRole("button", {name:"Restore vault"}).click();
  await fresh.getByRole("alert").filter({hasText:"Wrong backup passphrase"}).waitFor();
  await fresh.locator("#restore-password").fill(recoveryCode);
  await fresh.getByRole("button", {name:"Restore vault"}).click();
  await fresh.locator("#recovery-notice:visible").waitFor();
  await fresh.getByText("Share an invite", {exact:true}).click();
  assert.equal(await fresh.locator("#display-name").inputValue(), "Luna");
  assert.equal(await fresh.locator("body").getAttribute("data-planet"), "sage");
  await fresh.getByRole("button", {name:"Create invite link"}).click();
  await fresh.locator("#own-fingerprint:visible").waitFor();
  assert.equal(await fresh.locator("#own-fingerprint").inputValue(), fingerprint);
  const fallback = await browser.newPage();
  const fallbackSession = await fallback.context().newCDPSession(fallback);
  await fallbackSession.send("WebAuthn.enable");
  await fallbackSession.send("WebAuthn.addVirtualAuthenticator", {options:{
    protocol:"ctap2", transport:"internal", hasResidentKey:true, hasUserVerification:true, isUserVerified:true,
  }});
  await fallback.goto(origin);
  await fallback.locator("#profile-name").fill("Test");
  await fallback.locator("#passkey-action").click();
  await fallback.getByRole("alert").filter({hasText:"Choose a vault passphrase"}).waitFor();
  await fallback.reload();
  await fallback.getByRole("heading", {name:"Get started"}).waitFor();
  await fallback.getByRole("button", { name:"Use a passphrase instead" }).click();
  assert.ok(await fallback.locator("#passphrase").isVisible());
  console.log("PASS unsupported authenticator offered passphrase and left the vault empty.");
  console.log("PASS Chrome virtual passkey creation and unlock, profile invite, dark theme QR, recovery into a fresh mobile-sized profile with matching fingerprint.");
} finally {
  await browser.close();
}
