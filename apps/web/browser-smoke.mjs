import console from "node:console";
import { isIP } from "node:net";
import process from "node:process";
import { URL } from "node:url";
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { buffer as readBuffer } from "node:stream/consumers";
import { chromium } from "playwright-core";

const origin = process.env.ORBIT_RELAY_ORIGIN;
const executablePath = process.env.ORBIT_BROWSER_PATH;
const testCertificate = process.env.ORBIT_BROWSER_TEST_CERT;
if (!origin || !executablePath) throw new Error("Set ORBIT_RELAY_ORIGIN and ORBIT_BROWSER_PATH");

const args = ["--use-fake-device-for-media-stream"];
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
  const [aliceProfile, bobProfile] = await Promise.all([
    browser.newContext({ viewport: { width: 1280, height: 900 } }),
    browser.newContext({ viewport: { width: 390, height: 740 }, isMobile: true, hasTouch: true }),
  ]);
  let alice = await aliceProfile.newPage();
  const bob = await bobProfile.newPage();
  const errors = [];
  for (const page of [alice, bob]) page.on("pageerror", (error) => { errors.push(error.message); });
  const focused = (locator) => locator.evaluate((el) => el.ownerDocument.activeElement === el);
  const tabTo = async (page, locator) => {
    for (let step = 0; step < 40; step++) {
      if (await focused(locator)) return;
      await page.keyboard.press("Tab");
    }
    assert.fail(`Cannot reach ${locator} by keyboard`);
  };
  const activate = async (page, locator) => {
    await tabTo(page, locator);
    await page.keyboard.press("Enter");
  };
  const write = async (page, locator, value) => {
    await tabTo(page, locator);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(value);
  };
  const layout = async (page, stacked) => {
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth > globalThis.innerWidth), false);
    assert.equal(await page.evaluate(() => globalThis.matchMedia("(max-width: 740px)").matches), stacked);
    assert.ok(await page.locator("#lock").evaluate((el) => el.getBoundingClientRect().height >= 44));
  };
  const open = async (page, passphrase) => {
    const alternative = page.locator("#choose-passphrase");
    await page.locator("#choose-passphrase:visible, #passphrase:visible").first().waitFor();
    if (await alternative.isVisible() && !await page.locator("#passphrase").isVisible()) await activate(page, alternative);
    await write(page, page.getByLabel("Vault passphrase"), passphrase);
    await activate(page, page.getByRole("button", { name: "Open vault" }));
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
  const installSession = await aliceProfile.newCDPSession(alice);
  const manifest = await installSession.send("Page.getAppManifest");
  assert.deepEqual(manifest.errors, []);
  assert.equal(manifest.url, new URL("/manifest.webmanifest", origin).href);
  const app = JSON.parse(manifest.data);
  assert.equal(app.id, "/");
  assert.equal(app.start_url, "/");
  assert.equal(app.display, "standalone");
  await installSession.detach();
  await alice.waitForFunction(() => globalThis.document.querySelector(".brand img")?.naturalWidth === 512);
  await activate(alice, alice.getByRole("link", { name: "Skip to main content" }));
  assert.ok(await focused(alice.getByRole("main")));
  await open(alice, alicePassword);

  await alice.locator("#chats-title:visible").waitFor();
  await alice.locator("#home-button").click();
  const themeButton = alice.locator("#home-button");
  const themeReady = (page) => page.locator("html:not(.switching)").waitFor();
  await alice.getByRole("button", { name: "Switch to dark theme" }).click();
  await themeReady(alice);
  assert.ok(await alice.locator("html.dark").count());
  assert.ok(await themeButton.locator('img[src="/orbit-dark.png"]').evaluate((img) =>
    img.naturalWidth === 512 && img.ownerDocument.defaultView.getComputedStyle(img).visibility === "visible"));
  await alice.getByRole("button", { name: "View contacts" }).click();
  await alice.getByRole("button", { name: "Orbit home" }).click();
  assert.ok(await alice.locator("html.dark").count());
  await alice.emulateMedia({ reducedMotion: "reduce" });
  await alice.getByRole("button", { name: "Switch to light theme" }).press("Enter");
  assert.equal(await alice.locator("html.dark, html.switching").count(), 0);
  await alice.emulateMedia({ reducedMotion: "no-preference" });
  console.log("PASS: Home switches themes, Contacts returns home, reduced motion switches instantly");

  const invite = async (page, name) => {
    await write(page, page.getByLabel("Your name on the invite"), name);
    await activate(page, page.getByRole("button", { name: "Create invite link" }));
    await page.getByRole("region", { name: "Your invitation" }).waitFor();
    assert.ok(await focused(page.getByLabel("Your invite link")));
    const link = await page.getByLabel("Your invite link").inputValue();
    const fingerprint = await page.getByLabel("Your fingerprint", { exact: true }).inputValue();
    assert.ok(fingerprint?.trim());
    assert.equal(new URL(link).search, "");
    assert.ok(new URL(link).hash.startsWith("#invite="));
    return { link, fingerprint };
  };

  await activate(alice, alice.getByRole("button", { name: "New chat" }));
  const aliceInvite = await invite(alice, "Alice");
  await aliceProfile.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await activate(alice, alice.getByRole("button", { name: "Copy invite link", exact: true }));
  await alice.getByText("Invite link copied", { exact: true }).waitFor();
  const clipboardText = (page) => page.evaluate(() => globalThis.navigator.clipboard.readText());
  assert.ok(await clipboardText(alice) === aliceInvite.link, "Clipboard should contain Alice's invite link");
  const acceptLink = async (page, passphrase, issuedInvite, name, stacked) => {
    const before = bundleFetches.get(page);
    await page.goto(issuedInvite.link);
    if (passphrase) {
      await page.getByText("Open your vault to review the invitation.").waitFor();
      assert.equal(new URL(page.url()).hash, "");
      await open(page, passphrase);
    }
    await page.getByText(`Name on the invite: ${name}`).waitFor();
    await layout(page, stacked);
    assert.equal(new URL(page.url()).hash, "");
    assert.equal(await page.locator("#invite-fingerprint").textContent(), issuedInvite.fingerprint);
    if (stacked) {
      await activate(page, page.getByRole("button", { name: "Cancel review" }));
      const inviteField = page.getByLabel("Invite link", { exact: true });
      assert.ok(await focused(inviteField));
      const review = page.getByRole("button", { name: "Review invite" });
      const wrongOrigin = new URL(issuedInvite.link);
      wrongOrigin.port = wrongOrigin.port === "18444" ? "18445" : "18444";
      await write(page, inviteField, wrongOrigin.href);
      await activate(page, review);
      await page.getByRole("alert").filter({ hasText: "Use an invite link from this Orbit relay" }).waitFor();
      assert.equal(await review.isEnabled(), true);
      assert.equal(bundleFetches.get(page), before);
      await write(page, inviteField, issuedInvite.link);
      await activate(page, review);
    }
    const add = page.getByRole("button", { name: "Add verified contact" });
    assert.equal(await add.isDisabled(), true);
    const field = page.getByLabel("Fingerprint from the sender");
    assert.ok(await focused(page.getByRole("heading", { name: "Verify contact" })));
    await page.keyboard.press("Tab");
    assert.ok(await focused(field));
    assert.equal(await field.getAttribute("aria-describedby"), "fingerprint-help fingerprint-status");
    assert.ok(await field.evaluate((el) => el.matches(":focus-visible")));
    await page.keyboard.insertText("0000");
    await page.getByText("Fingerprints do not match", { exact: true }).waitFor();
    assert.equal(await add.isDisabled(), true);
    assert.equal(await field.getAttribute("aria-invalid"), "true");
    assert.equal(bundleFetches.get(page), before);
    await write(page, field, issuedInvite.fingerprint.toLowerCase());
    await page.getByText("Fingerprints match", { exact: true }).waitFor();
    assert.equal(await field.getAttribute("aria-invalid"), "false");
    await activate(page, add);
    await page.getByRole("button", { name: `Open chat with ${name}` }).waitFor();
    assert.equal(bundleFetches.get(page), (before ?? 0) + 1);
    assert.ok(await focused(page.getByRole("button", { name: "Share a return invite" })));
  };

  await acceptLink(bob, bobPassword, aliceInvite, "Alice", true);
  await activate(bob, bob.getByRole("button", { name: "Share a return invite" }));
  assert.ok(await focused(bob.getByLabel("Your name on the invite")));
  const bobInvite = await invite(bob, "Bob");
  const bobSession = await bobProfile.newCDPSession(bob);
  const { targetInfo: { browserContextId } } = await bobSession.send("Target.getTargetInfo");
  assert.ok(browserContextId);
  for (const allowWithoutSanitization of [false, true]) {
    await bobSession.send("Browser.setPermission", {
      permission: { name: "clipboard-write", allowWithoutSanitization },
      setting: "denied",
      origin,
      browserContextId,
    });
  }
  assert.equal(await bob.evaluate(async () => (
    await globalThis.navigator.permissions.query({ name: "clipboard-write" })
  ).state), "denied");
  const manualCopy = async (buttonName, fieldName, expected) => {
    await bob.bringToFront();
    const field = bob.getByLabel(fieldName, { exact: true });
    await bob.getByRole("button", { name: buttonName, exact: true }).tap();
    const feedback = bob.getByText("Press Ctrl+C or Command+C, or touch and hold the field and choose Copy.", { exact: true });
    const feedbackId = await field.getAttribute("aria-describedby");
    await feedback.and(bob.locator(`#${feedbackId}`)).waitFor();
    assert.ok(await field.evaluate((el, value) => (
      el.ownerDocument.activeElement === el && el.value.slice(el.selectionStart, el.selectionEnd) === value
    ), expected), `Manual copy should focus and select the entire ${fieldName.toLowerCase()} field`);
    await bob.keyboard.press("ControlOrMeta+c");
    await alice.bringToFront();
    const copied = await clipboardText(alice);
    assert.ok(copied === expected, `Clipboard should contain the selected ${fieldName.toLowerCase()}`);
    return copied;
  };
  const manualInvite = {
    link: await manualCopy("Copy invite link", "Your invite link", bobInvite.link),
    fingerprint: await manualCopy("Copy fingerprint", "Your fingerprint", bobInvite.fingerprint),
  };
  await layout(bob, true);
  await acceptLink(alice, undefined, manualInvite, "Bob", false);
  const composer = (page) => page.getByRole("textbox", { name: "Message", exact: true });
  for (const page of [alice, bob]) {
    await activate(page, page.getByRole("button", { name: "Go to conversation" }));
    assert.ok(await focused(composer(page)));
    assert.ok(await composer(page).evaluate((el) => {
      const bounds = el.getBoundingClientRect();
      return bounds.top >= 0 && bounds.bottom <= el.ownerDocument.documentElement.clientHeight;
    }));
  }
  const chatPanel = (page) => page.getByRole("button", { name: "Chats", exact: true });
  assert.ok((await alice.locator("#chat").boundingBox()).width > 1100);
  await bob.emulateMedia({ reducedMotion: "reduce" });
  for (const width of [320, 768, 390]) {
    await bob.setViewportSize({ width, height: 740 });
    assert.equal(await bob.evaluate(() => globalThis.document.documentElement.scrollWidth > globalThis.innerWidth), false);
    const dock = await bob.locator(".dock").boundingBox();
    assert.ok(dock.x >= 0 && dock.x + dock.width <= width && dock.y + dock.height <= 740);
    if (width <= 390) assert.ok((await bob.locator(".top").boundingBox()).height < 80);
  }
  await composer(alice).fill("Unsent draft");
  await alice.getByRole("button", { name: "New chat" }).click();
  await alice.getByLabel("Your name on the invite").waitFor();
  await alice.locator("#panel-backdrop").click({ position: { x: 850, y: 200 } });
  assert.equal(await composer(alice).inputValue(), "Unsent draft");
  await composer(alice).clear();
  for (const page of [alice, bob]) {
    await chatPanel(page).click();
    await page.getByRole("heading", { name: "Chats & contacts" }).waitFor();
    assert.ok(await focused(page.getByRole("heading", { name: "Chats & contacts" })));
    await page.keyboard.press("Escape");
    assert.ok(await focused(chatPanel(page)));
    assert.equal(await chatPanel(page).getAttribute("aria-expanded"), "false");
  }
  const drawerMotion = await alice.locator(".panel-track").evaluate(async (track) => {
    const doc = track.ownerDocument;
    const view = doc.defaultView;
    const toggle = doc.getElementById("panel-toggle");
    const backdrop = doc.getElementById("panel-backdrop");
    await Promise.all(track.getAnimations().map((animation) => animation.finished));
    toggle.click();
    void view.getComputedStyle(track).transform;
    const opening = track.getAnimations().find((animation) => animation.transitionProperty === "transform");
    await opening.finished;
    toggle.click();
    void view.getComputedStyle(track).transform;
    const closing = track.getAnimations().find((animation) => animation.transitionProperty === "transform");
    const dimming = backdrop.getAnimations().find((animation) => animation.transitionProperty === "opacity");
    closing.currentTime = dimming.currentTime = 120;
    const halfway = {
      moving: track.getBoundingClientRect().left < track.parentElement.getBoundingClientRect().left,
      panelVisible: view.getComputedStyle(track).visibility === "visible",
      backdropFading: Number(view.getComputedStyle(backdrop).opacity) > 0,
      equalDuration: opening.effect.getTiming().duration === closing.effect.getTiming().duration,
    };
    await Promise.all([...track.getAnimations(), ...backdrop.getAnimations()].map((animation) => animation.finished));
    return {
      ...halfway,
      closed: view.getComputedStyle(track).visibility === "hidden" &&
        view.getComputedStyle(backdrop).visibility === "hidden",
    };
  });
  assert.deepEqual(drawerMotion, { moving: true, panelVisible: true, backdropFading: true, equalDuration: true, closed: true });
  console.log("PASS: sidebar and backdrop stay visible through the closing slide");
  assert.ok(navigations.length >= 2);
  console.log("PASS: compact header and composer fit at 320, 390 and 768px; New chat preserves drafts; backdrop and Escape dismiss the panel");
  assert.ok(navigations.every((url) => !new URL(url).search && !new URL(url).hash));
  console.log("PASS: desktop (1280px) and mobile (390px) invite layouts fit; keyboard focus moves from verification to return invite and composer");
  console.log("PASS: a wrong-origin invite shows an error and the same form can review a corrected link");
  console.log("PASS: clipboard denial selected the complete return link and fingerprint for manual copy; Alice verified the manually copied invite");
  console.log("PASS: both invite links opened without sending fragments; mismatched fingerprints blocked approval and exposed an invalid-field state");
  const send = async (page, text) => {
    await write(page, composer(page), text);
    await activate(page, page.getByRole("button", { name: "Send", exact: true }));
    await page.waitForFunction(() => {
      const field = globalThis.document.getElementById("text");
      return field.value === "" && field.ownerDocument.activeElement === field;
    }, undefined, { timeout: 5000 });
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

  await alice.locator("#attach-toggle").click();
  for (const [label, accept] of [["Images", "image/*"], ["Videos", "video/*"], ["Documents", ".pdf"]]) {
    const chooser = alice.waitForEvent("filechooser");
    await alice.getByRole("button", { name: label, exact: true }).click();
    const picker = await chooser;
    assert.ok((await picker.element().getAttribute("accept")).includes(accept));
    await picker.setFiles([]);
  }
  await composer(alice).click();
  assert.equal(await alice.locator("#attach-toggle").getAttribute("aria-expanded"), "false");
  await alice.locator("#attach-toggle").click();
  await alice.keyboard.press("Escape");
  assert.ok(await focused(alice.locator("#attach-toggle")));
  console.log("PASS: image, video and document chooser filters, outside click and Escape dismissal");
  const binaryName = "boundary.bin";
  const binary = Buffer.alloc(32768, 255);
  await alice.locator("#attach-toggle").click();
  await alice.getByLabel("File (up to 2 MiB)").setInputFiles({
    name: binaryName, mimeType: "application/octet-stream", buffer: binary,
  });
  await alice.getByRole("button", { name: "Send file", exact: true }).click();
  await message(alice, binaryName).getByText("Accepted by relay", { exact: true }).waitFor();

  const largeName = "large-document.txt";
  const largeDocument = Buffer.alloc(2 * 1024 * 1024, 65);
  await alice.locator("#attach-toggle").click();
  await alice.getByLabel("File (up to 2 MiB)").setInputFiles({
    name: largeName, mimeType: "text/plain", buffer: largeDocument,
  });
  await alice.getByRole("button", { name: "Send file", exact: true }).click();
  await message(alice, largeName).waitFor();

  await bobProfile.setOffline(false);
  await connection(bob, "Connected").waitFor();
  await message(bob, first).waitFor();
  await bob.getByRole("button", { name: `Open ${binaryName}` }).click();
  assert.equal(await bob.locator("#file-content").textContent(), "ff ".repeat(binary.length).trimEnd());
  await bob.getByRole("button", { name: "Close preview" }).click();
  const openLarge = (page) => page.getByRole("button", { name: "Open " + largeName, exact: true });
  await openLarge(bob).click();
  assert.match(await bob.locator("#file-format").textContent(), /first 32 KiB/);
  const downloadLarge = bob.waitForEvent("download");
  await bob.getByRole("link", { name: "Save a copy" }).click();
  assert.deepEqual(await readBuffer(await (await downloadLarge).createReadStream()), largeDocument);
  await bob.getByRole("button", { name: "Close preview" }).click();
  console.log("PASS: 2 MiB attachment decoded before first reply after recipient reconnect");
  console.log("PASS: full 32 KiB binary attachment accepted before first reply and opened byte-for-byte after recipient reconnect");
  await message(alice, first).getByText("Delivered", { exact: true }).waitFor();
  assert.equal(await message(bob, first).count(), 1);
  console.log("PASS: queued offline → accepted with Bob offline → delivered after Bob reconnects");
  await bob.reload();
  await bob.getByLabel("Vault passphrase").fill("disposable-incorrect-password");
  await bob.getByRole("button", { name: "Open vault" }).click();
  await bob.getByRole("alert").waitFor({ timeout: 10_000 });
  await open(bob, bobPassword);
  await bob.locator("#chats-title:visible").waitFor();
  await bob.getByRole("button", { name: "Open chat with Alice" }).click();
  await bob.getByRole("button", { name: "Orbit home" }).click();
  await bob.locator("#satellites button").click();
  const reply = "Bob replied after reopening his vault";
  await send(bob, reply);
  await message(alice, reply).waitFor();
  await alice.locator("#message-announcement").filter({ hasText: `New message from Bob: ${reply}` }).waitFor({ state: "attached" });
  await message(bob, reply).getByText("Delivered", { exact: true }).waitFor();
  console.log("PASS: Bob → Alice after reload; wrong vault passphrase rejected and contacts restored");
  await bob.getByRole("button", { name: "Chat settings" }).click();
  await bob.getByRole("checkbox", { name: "Send delivery confirmations" }).uncheck();
  await bob.getByRole("button", { name: "Done", exact: true }).click();
  const noReceipt = "Accepted even with delivery confirmations off";
  await send(alice, noReceipt);
  await message(bob, noReceipt).waitFor();
  await message(alice, noReceipt).getByText("Accepted by relay", { exact: true }).waitFor();
  assert.equal(await message(alice, noReceipt).getByText("Delivered", { exact: true }).count(), 0);
  console.log("PASS: with receipt sharing off, sender remains at Accepted");

  // Recovery must start a fresh session, even when the relay still holds old ciphertext.
  await chatPanel(alice).click();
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
  await alice.getByRole("button", { name: "Open chat with Bob" }).waitFor();
  assert.equal(await message(alice, oldCiphertext).count(), 0);
  await alice.getByText("Share an invite", { exact: true }).click();
  assert.equal((await invite(alice, "Alice")).fingerprint, aliceInvite.fingerprint);

  await bob.getByRole("button", { name: "Chat settings" }).click();
  await bob.getByRole("checkbox", { name: "Send delivery confirmations" }).check();
  await bob.getByRole("button", { name: "Done", exact: true }).click();
  await alice.getByRole("button", { name: "Open chat with Bob" }).click();
  const recoveredText = "Alice sent a fresh message after recovery";
  await send(alice, recoveredText);
  await message(bob, recoveredText).waitFor();
  await message(alice, recoveredText).getByText("Delivered", { exact: true }).waitFor();
  const recoveredReply = "Bob replied to Alice's recovered profile";
  await send(bob, recoveredReply);
  await message(alice, recoveredReply).waitFor();
  console.log("PASS: cleared browser data; rejected tampering and wrong passphrase; restored fingerprint, contact, and two-way messaging");

  const fileName = "orbit-note.txt";
  const fileBytes = Buffer.from("Private test file\n<article>Show markup literally.</article>");
  const attachFile = async (page, buffer) => {
    await page.getByLabel("File (up to 2 MiB)").setInputFiles({ name: fileName, mimeType: "text/plain", buffer });
    await page.getByRole("button", { name: "Send file", exact: true }).click();
  };
  await alice.locator("#attach-toggle").click();
  await attachFile(alice, Buffer.alloc(2 * 1024 * 1024 + 1));
  const sizeWarning = alice.getByRole("alert").filter({ hasText: "2 MiB or smaller" });
  await sizeWarning.waitFor();
  await sizeWarning.waitFor({ state: "hidden", timeout: 5000 });
  await attachFile(alice, Buffer.alloc(2 * 1024 * 1024 + 1));
  await sizeWarning.waitFor();
  await alice.getByRole("button", { name: "Orbit home" }).click();
  assert.equal(await sizeWarning.count(), 0);
  await alice.locator("#satellites button").filter({ hasText: "Bob" }).click();
  assert.equal(await sizeWarning.count(), 0);
  await alice.locator("#attach-toggle").click();
  await attachFile(alice, fileBytes);
  const openFile = (page) => page.getByRole("button", { name: `Open ${fileName}`, exact: true });
  await openFile(bob).click();
  const viewer = bob.getByRole("dialog", { name: fileName });
  await viewer.waitFor();
  assert.equal(await viewer.locator("pre").textContent(), fileBytes.toString());
  assert.equal(await viewer.locator("article").count(), 0);
  const saved = bob.waitForEvent("download");
  await viewer.getByRole("link", { name: "Save a copy" }).click();
  const copy = await saved;
  assert.equal(copy.suggestedFilename(), fileName);
  const copyPath = await copy.path();
  assert.deepEqual(await readFile(copyPath), fileBytes);
  await viewer.getByRole("button", { name: "Close preview" }).click();
  assert.equal(await bob.locator("#save-file").getAttribute("href"), null);
  assert.equal(await bob.locator("#file-content").textContent(), "");
  await message(alice, fileName).getByText("Delivered", { exact: true }).waitFor();
  await Promise.all([aliceProfile, bobProfile].map((profile) => profile.grantPermissions(["microphone"], { origin })));
  const hold = (page) => page.getByRole("button", { name: "Hold to record" });
  const notes = (page) => page.getByRole("button", { name: "Play voice note" });
  const recorded = async (page) => {
    try {
      await page.locator("#voice-status").filter({ hasText: "Recording ·" }).waitFor({ timeout: 8000 });
    } catch (error) {
      throw new Error(`Recording did not start: ${await page.locator("#voice-status").textContent()}`, { cause: error });
    }
  };
  const play = async (page, index) => {
    await notes(page).nth(index).click();
    await page.waitForFunction(() => {
      const audio = globalThis.document.querySelector("#voice-audio");
      return audio.currentTime > 0.1 && !audio.error;
    });
  };
  await alice.bringToFront();
  await hold(alice).click();
  assert.equal(await notes(alice).count(), 0);
  await hold(alice).hover();
  await alice.mouse.down();
  await recorded(alice);
  await alice.waitForTimeout(1350);
  await alice.mouse.up();
  await message(alice, "Play voice note").getByText("Delivered", { exact: true }).waitFor();
  await bob.bringToFront();
  await play(bob, 0);
  await hold(bob).focus();
  await bob.keyboard.down("Space");
  await recorded(bob);
  await bob.keyboard.press("Escape");
  await bob.keyboard.up("Space");
  assert.equal(await notes(bob).count(), 1);
  await bob.keyboard.down("Space");
  await recorded(bob);
  await bob.waitForTimeout(1350);
  await bob.keyboard.up("Space");
  await message(bob, "Play voice note").getByText("Delivered", { exact: true }).waitFor();
  await alice.bringToFront();
  await play(alice, 1);
  await bob.bringToFront();
  await play(bob, 0);
  await bob.getByRole("button", { name: "Close & wipe" }).click();
  await bob.getByRole("button", { name: "Open chat with Alice" }).click();
  assert.equal(await openFile(bob).count(), 0);
  assert.equal(await notes(bob).count(), 0);
  assert.equal(await bob.locator("#voice-audio").getAttribute("src"), null);
  assert.equal(await notes(alice).count(), 2);
  assert.deepEqual(await readFile(copyPath), fileBytes);
  await openFile(alice).click();
  assert.equal(await alice.locator("#file-content").textContent(), fileBytes.toString());
  await alice.keyboard.press("Escape");
  console.log("PASS: oversize file rejected; recipient opened exact text as inert content and saved identical bytes; recipient wipe removed attachment while sender and saved copy retained it");

  await aliceProfile.setOffline(true);
  await connection(alice, "Offline").waitFor();
  const pendingText = "In flight when the local transcript was cleared";
  await send(alice, pendingText);
  await message(alice, pendingText).getByText("Queued", { exact: true }).waitFor();
  await alice.getByRole("button", { name: "Close & wipe" }).click();
  await alice.getByRole("status").filter({ hasText: "Local transcript cleared for Bob." }).waitFor();
  await alice.getByRole("searchbox").fill("absent");
  assert.equal(await alice.getByRole("button", { name: "Open chat with Bob" }).count(), 0);
  await alice.getByRole("searchbox").fill("bo");
  await alice.getByRole("button", { name: "Open chat with Bob" }).click();
  assert.equal(await alice.locator("#messages li").count(), 0);
  assert.equal(await openFile(alice).count(), 0);
  assert.equal(await notes(alice).count(), 0);
  assert.equal(await alice.locator("#voice-audio").getAttribute("src"), null);
  console.log("PASS: two profiles recorded using pointer and keyboard holds, exchanged and played WebM/Opus notes; Escape discarded a recording and each local wipe cleared the player and notes");
  assert.equal(await alice.locator("#file-content").textContent(), "");
  await aliceProfile.setOffline(false);
  await connection(alice, "Connected").waitFor();
  await message(bob, pendingText).waitFor();
  assert.equal(await alice.locator("#messages li").count(), 0);
  await chatPanel(alice).click();
  await alice.getByRole("button", { name: "Close all" }).click();
  assert.equal(await alice.locator("#chat").isVisible(), false);
  await alice.getByRole("button", { name: "Wipe and lock" }).click();
  await alice.getByRole("heading", { name: "Open your vault" }).waitFor();
  console.log("PASS: contact search, local wipe, queued delivery after wipe, empty reopened transcript, close all and lock");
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
