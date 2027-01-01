import { bytesToHex, computeIdentityTupleHash, FILE_PART_BYTES, MAX_INLINE_FILE_BYTES, MAX_TRANSFER_FILE_BYTES, type FilePart, randomBytes, restorePrekeyBundle, type InlineFile } from "@orbit/core";
import { HttpDirectoryClient, OrbitClient, type OutgoingTextStatus } from "@orbit/client-sdk/browser";
import { formatFingerprint, inviteFingerprint, makeInviteLink, matchesFingerprint, readInvite } from "./inviteLink.js";
import { openBackup, sealBackup } from "./backup.js";
import { RelayConnection } from "./connection.js";
import { IndexedDbTier1Store } from "./indexedStore.js";
import { bindVoiceRecorder, voiceFilename, voiceMime } from "./voice.js";

import { createPasskey, unlockWithPasskey } from "./passkey.js";
import { drawInvite } from "./inviteQr.js";

function element<T extends HTMLElement>(id: string, kind: { new(): T }): T {
  const found = document.getElementById(id);
  if (!(found instanceof kind)) throw new Error(`Missing UI element ${id}`);
  return found;
}

const unlockForm = element("unlock", HTMLFormElement);
const passphrase = element("passphrase", HTMLInputElement);
let selected = "";
let lastAdded = "";
const contacts = new Map<string, string>();
const search = element("search", HTMLInputElement);
const directoryList = element("directory-list", HTMLDivElement);
const chat = element("chat", HTMLElement);
const workspace = element("workspace", HTMLDivElement);
const panel = element("orbit-panel", HTMLElement);
const panelToggle = element("panel-toggle", HTMLButtonElement);
const panelHide = element("panel-hide", HTMLButtonElement);
let panelOpen = false;
const newChat = element("new-chat", HTMLButtonElement);
const wipeStatus = element("wipe-status", HTMLParagraphElement);
let filter = "all";
const name = element("contact-name", HTMLInputElement);
const inviteInput = element("invite-input", HTMLTextAreaElement);
const inviteOutput = element("invite-output", HTMLTextAreaElement);
const ownFingerprint = element("own-fingerprint", HTMLTextAreaElement);
const copyLinkStatus = element("copy-link-status", HTMLParagraphElement);
const copyFingerprintStatus = element("copy-fingerprint-status", HTMLParagraphElement);
const makeInvite = element("make-invite", HTMLFormElement);
const addContact = element("add-contact", HTMLDetailsElement);
const shareInvite = element("share-invite", HTMLDetailsElement);
const displayName = element("display-name", HTMLInputElement);
const accept = element("accept", HTMLFormElement);
const addButton = element("add-button", HTMLButtonElement);
const fingerprintInput = element("fingerprint-input", HTMLInputElement);
const fingerprintStatus = element("fingerprint-status", HTMLParagraphElement);
const returnInvite = element("return-invite", HTMLDivElement);
const shareBack = element("share-back", HTMLButtonElement);
let reviewedInvite: { uri: string; fingerprint: string } | undefined;
let linkedInvite: string | undefined;
const sendButton = element("send-button", HTMLButtonElement);
const text = element("text", HTMLInputElement);
const status = element("status", HTMLParagraphElement);
const alert = element("error", HTMLParagraphElement);
const messages = element("messages", HTMLOListElement);
const messageAnnouncement = element("message-announcement", HTMLParagraphElement);
const lock = element("lock", HTMLButtonElement);
type MessageState = OutgoingTextStatus["state"] | "delivered";
interface Message {
  text: string;
  file?: InlineFile;
  time: number;
  envelopeId?: string;
  identityHash?: string;
  state?: MessageState;
  outgoing?: boolean;
}
const conversations = new Map<string, Message[]>();
interface IncomingTransfer {
  contact: string;
  file: InlineFile;
  received: Set<number>;
  timer: number;
}
const incomingTransfers = new Map<string, IncomingTransfer>();
const sendingTransfers = new Map<string, AbortController>();

function discardIncomingTransfer(id: string) {
  const transfer = incomingTransfers.get(id);
  if (!transfer) return;
  window.clearTimeout(transfer.timer);
  transfer.file.bytes.fill(0);
  incomingTransfers.delete(id);
}

function assemblePart(contact: string, sessionId: string, part: FilePart): InlineFile | undefined {
  const id = JSON.stringify([contact, sessionId, bytesToHex(part.transferId)]);
  let transfer = incomingTransfers.get(id);
  if (!transfer) {
    if (incomingTransfers.size >= 4) return;
    transfer = {
      contact,
      file: { name: part.name, bytes: new Uint8Array(part.totalBytes) },
      received: new Set(),
      timer: window.setTimeout(() => { discardIncomingTransfer(id); }, 10 * 60 * 1000),
    };
    incomingTransfers.set(id, transfer);
  }
  if (transfer.file.name !== part.name ||
      transfer.file.bytes.length !== part.totalBytes || transfer.received.has(part.index)) return;
  transfer.file.bytes.set(part.bytes, part.index * FILE_PART_BYTES);
  transfer.received.add(part.index);
  if (transfer.received.size !== Math.ceil(part.totalBytes / FILE_PART_BYTES)) return;
  window.clearTimeout(transfer.timer);
  incomingTransfers.delete(id);
  return transfer.file;
}

const pendingFiles = new WeakMap<InlineFile, Message[]>();
const audio = element("voice-audio", HTMLAudioElement);
const player = element("voice-player", HTMLDivElement);
let audioUrl: string | undefined;
function stopPlayback() {
  if (!audioUrl) return;
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  URL.revokeObjectURL(audioUrl);
  audioUrl = undefined;
  player.hidden = true;
}
element("voice-stop", HTMLButtonElement).addEventListener("click", stopPlayback);
window.addEventListener("pagehide", stopPlayback);
function playNote(file: InlineFile) {
  stopPlayback();
  const url = URL.createObjectURL(new Blob([Uint8Array.from(file.bytes)], { type: voiceMime }));
  audioUrl = url;
  audio.src = url;
  player.hidden = false;
  void audio.play().catch(() => {
    if (audioUrl !== url) return;
    stopPlayback();
    alert.textContent = "Unable to play this voice note.";
    alert.hidden = false;
  });
}
const fileForm = element("file-send", HTMLFormElement);
const home = element("home", HTMLElement);
const homeButton = element("home-button", HTMLButtonElement);
const attach = element("attach", HTMLDivElement);
const attachToggle = element("attach-toggle", HTMLButtonElement);
const fileInput = element("attachment", HTMLInputElement);
const fileChoice = element("file-choice", HTMLSpanElement);
const fileConfirm = element("file-confirm", HTMLButtonElement);

function setPicker(open: boolean) {
  fileForm.inert = !open;
  attachToggle.setAttribute("aria-expanded", String(open));
  if (!open) {
    fileForm.reset();
    fileChoice.textContent = "";
    fileConfirm.hidden = true;
  }
}
attachToggle.addEventListener("click", () => { setPicker(fileForm.inert); });
document.addEventListener("click", (event) => {
  if (!fileForm.inert && event.target instanceof Node && !attach.contains(event.target)) setPicker(false);
}, true);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || fileForm.inert) return;
  setPicker(false);
  attachToggle.focus();
});
for (const choice of fileForm.querySelectorAll<HTMLButtonElement>("[data-accept]")) {
  choice.addEventListener("click", () => {
    fileInput.accept = choice.dataset["accept"] ?? "";
    fileInput.click();
  });
}
fileInput.addEventListener("change", () => {
  const source = fileInput.files?.[0];
  fileChoice.textContent = source ? `${source.name} · ${Math.ceil(source.size / 1024).toLocaleString()} KiB` : "";
  fileConfirm.hidden = !source;
  if (source) fileConfirm.focus();
});
const viewer = element("file-viewer", HTMLDialogElement);
const saveFile = element("save-file", HTMLAnchorElement);
const fileContent = element("file-content", HTMLPreElement);
const fileMedia = element("file-media", HTMLDivElement);
let previewUrl: string | undefined;
let renderedContact = "";

function clearPreview() {
  const video = fileMedia.querySelector("video");
  if (video) {
    video.pause();
    video.removeAttribute("src");
    video.load();
  }
  fileMedia.replaceChildren();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = undefined;
  saveFile.removeAttribute("href");
  saveFile.removeAttribute("download");
  fileContent.textContent = "";
  element("file-format", HTMLParagraphElement).textContent = "";
  element("file-title", HTMLHeadingElement).textContent = "";
}

function closePreview() {
  viewer.close();
  clearPreview();
}
viewer.addEventListener("cancel", (event) => { event.preventDefault(); closePreview(); });
element("close-preview", HTMLButtonElement).addEventListener("click", closePreview);

function openFile(file: InlineFile) {
  clearPreview();
  element("file-title", HTMLHeadingElement).textContent = file.name;
  const extension = file.name.split(".").at(-1)?.toLowerCase() ?? "";
  const imageTypes = new Map([["png", "image/png"], ["jpeg", "image/jpeg"], ["jpg", "image/jpeg"], ["webp", "image/webp"]]);
  const videoTypes = new Map([["webm", "video/webm"], ["mp4", "video/mp4"]]);
  const imageType = imageTypes.get(extension);
  const videoType = videoTypes.get(extension);
  const mediaType = imageType ?? videoType;
  previewUrl = URL.createObjectURL(new Blob([Uint8Array.from(file.bytes)], { type: mediaType ?? "application/octet-stream" }));
  let format = "File";
  fileContent.hidden = Boolean(mediaType);
  if (mediaType) {
    if (imageType) {
      const image = document.createElement("img");
      image.alt = file.name;
      image.src = previewUrl;
      fileMedia.append(image);
      format = "Image preview";
    } else {
      const video = document.createElement("video");
      video.controls = true;
      video.playsInline = true;
      video.preload = "metadata";
      video.src = previewUrl;
      fileMedia.append(video);
      format = "Video preview";
    }
  } else {
    format = previewFileBytes(file);
  }
  element("file-format", HTMLParagraphElement).textContent = format + " · " + file.bytes.length.toLocaleString() + " bytes";
  saveFile.href = previewUrl;
  saveFile.download = file.name;
  viewer.showModal();
}

function previewFileBytes(file: InlineFile): string {
  const sample = file.bytes.subarray(0, MAX_INLINE_FILE_BYTES);
  let content: string;
  let format: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: sample.length < file.bytes.length });
    if (/[\p{Cc}]/u.test(content.replace(/[\t\r\n]/gu, ""))) throw new Error("Binary content");
    format = "Text preview";
  } catch {
    content = Array.from(sample, (byte) => byte.toString(16).padStart(2, "0")).join(" ");
    format = "Binary preview (hex)";
  }
  fileContent.textContent = content;
  return sample.length < file.bytes.length ? format + " · first 32 KiB" : format;
}
const deliveryStates: Record<MessageState, string> = {
  queued: "Queued", accepted: "Accepted by relay", delivered: "Delivered", expired: "Expired",
};
const receipts = element("send-receipts", HTMLInputElement);
receipts.checked = localStorage.getItem("orbit-send-receipts") !== "off";
receipts.addEventListener("change", () => {
  localStorage.setItem("orbit-send-receipts", receipts.checked ? "on" : "off");
});
let unlocked: { client: OrbitClient; directory: HttpDirectoryClient; store: IndexedDbTier1Store; connection: RelayConnection } | undefined;

function initials(contact: string) {
  return contact.trim().split(/\s+/u).slice(0, 2).map((part) => Array.from(part)[0]).join("").toLocaleUpperCase();
}

function showDirectory() {
  home.hidden = true;
  finishThemeAnimation();
  updateLogoLabel();
  workspace.hidden = false;
}

function showHome() {
  if (!unlocked) return;
  selected = "";
  text.value = "";
  messageAnnouncement.textContent = "";
  panelOpen = false;
  render();
  workspace.hidden = true;
  home.hidden = false;
  updateLogoLabel();
  renderHome();
  element("home-title", HTMLHeadingElement).focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

function renderHome() {
  const people = [...new Set([...conversations.keys(), ...contacts.keys()])].slice(0, 4);
  element("home-hint", HTMLElement).textContent = people.length
    ? "Choose a person to open your chat."
    : "Start with someone you trust. Create a link with New chat or use one you received.";
  element("satellites", HTMLElement).replaceChildren(...people.map((person) => {
    const button = document.createElement("button");
    const badge = document.createElement("span");
    badge.textContent = initials(person);
    badge.setAttribute("aria-hidden", "true");
    const label = document.createElement("strong");
    label.textContent = person;
    button.append(badge, label);
    button.addEventListener("click", () => { showChat(person); });
    return button;
  }));
}
const root = document.documentElement;
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let themeTransition: ViewTransition | undefined;
let mobileRipple: AbortController | undefined;
const isAndroid = /Android/i.test(navigator.userAgent);
let lastThemeTap = -Infinity;
const waveSize = 128;

function makeThemeWave(color: string) {
  const wave = document.createElement("canvas");
  wave.className = "theme-wave";
  wave.width = wave.height = waveSize;
  const paint = wave.getContext("2d");
  if (!paint) return undefined;
  paint.fillStyle = color;
  paint.beginPath();
  paint.arc(waveSize / 2, waveSize / 2, waveSize / 2, 0, 2 * Math.PI);
  paint.fill();
  return wave;
}

// Prepare both textures before the first tap, so raster setup stays out of the animation.
const mobileWaves = isAndroid ? { light: makeThemeWave("#fbf9f5"), dark: makeThemeWave("#131412") } : undefined;

function updateLogoLabel() {
  const next = root.classList.contains("dark") ? "light" : "dark";
  const label = home.hidden ? "Orbit home" : "Switch to " + next + " theme";
  homeButton.setAttribute("aria-label", label);
  homeButton.title = label;
}

function applyTheme() {
  const dark = root.classList.toggle("dark");
  updateLogoLabel();
  try {
    localStorage.setItem("orbit-theme", dark ? "dark" : "light");
  } catch {
    // Switching still works for this page without browser storage.
  }
}

function finishThemeAnimation() {
  themeTransition?.skipTransition();
  mobileRipple?.abort();
}

async function switchMobileTheme(x: number, y: number, radius: number) {
  const wave = root.classList.contains("dark") ? mobileWaves?.light : mobileWaves?.dark;
  if (!wave) {
    applyTheme();
    return;
  }
  const overlay = document.createElement("div");
  overlay.className = "theme-wave-overlay";
  overlay.setAttribute("aria-hidden", "true");
  wave.style.left = `${String(x - waveSize / 2)}px`;
  wave.style.top = `${String(y - waveSize / 2)}px`;
  const pending = new AbortController();
  mobileRipple = pending;
  root.classList.add("switching", "mobile-ripple");
  overlay.append(wave);
  document.body.append(overlay);
  const spin = element("orbit-mark", HTMLElement).animate(
    [{ transform: "rotate(0turn)" }, { transform: "rotate(1turn)" }],
    { duration: 580, easing: "cubic-bezier(.35,0,.2,1)" },
  );
  const spread = wave.animate([{ transform: "scale(0)" }, { transform: `scale(${String(radius * 2 / waveSize)})` }],
    { duration: 340, easing: "cubic-bezier(.35,0,.2,1)", fill: "forwards" });
  let fade: Animation | undefined;
  let applied = false;
  pending.signal.addEventListener("abort", () => {
    spin.cancel();
    spread.cancel();
    fade?.cancel();
  }, { once: true });
  const spinFinished = spin.finished.catch(() => undefined);
  try {
    await spread.finished;
    applyTheme();
    applied = true;
    fade = wave.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, fill: "forwards" });
    await Promise.all([fade.finished, spinFinished]);
  } catch {
    if (!applied) applyTheme();
  } finally {
    // Clear filling effects before reusing this detached texture.
    spread.cancel();
    fade?.cancel();
    overlay.remove();
    root.classList.remove("switching", "mobile-ripple");
    mobileRipple = undefined;
  }
}

function switchTheme() {
  if (themeTransition || mobileRipple) return;
  if (reducedMotion.matches || typeof document.startViewTransition !== "function") {
    applyTheme();
    return;
  }

  const mark = element("orbit-mark", HTMLElement).getBoundingClientRect();
  const x = mark.left + mark.width / 2;
  const y = mark.top + mark.height / 2;
  const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
  if (isAndroid) {
    void switchMobileTheme(x, y, radius);
    return;
  }
  root.style.setProperty("--wave-origin", `${String(x)}px ${String(y)}px`);
  root.style.setProperty("--wave-radius", `${String(Math.ceil(radius))}px`);
  root.classList.add("switching");
  themeTransition = document.startViewTransition(applyTheme);
  // A resize or navigation may skip the animation while the theme still changes.
  void themeTransition.ready.catch(() => undefined);
  void themeTransition.finished.finally(() => {
    root.classList.remove("switching");
    root.style.removeProperty("--wave-origin");
    root.style.removeProperty("--wave-radius");
    themeTransition = undefined;
  });
}

window.addEventListener("resize", finishThemeAnimation);
reducedMotion.addEventListener("change", finishThemeAnimation);
homeButton.addEventListener("click", (event) => {
  if (home.hidden) {
    lastThemeTap = -Infinity;
    showHome();
    return;
  }
  if (isAndroid && event.detail > 0) {
    const now = performance.now();
    // Ignore a continuous tap burst even if its last taps arrive after the ripple.
    const repeated = now - lastThemeTap < 500;
    lastThemeTap = now;
    if (repeated) return;
  }
  switchTheme();
});
element("browse", HTMLButtonElement).addEventListener("click", () => {
  showDirectory();
  element("chats-title", HTMLHeadingElement).focus();
});
element("join", HTMLButtonElement).addEventListener("click", () => {
  showDirectory();
  addContact.open = true;
  inviteInput.focus();
});

function showChat(contact: string) {
  showDirectory();
  panelOpen = false;
  if (selected !== contact) text.value = "";
  selected = contact;
  conversations.set(contact, conversations.get(contact) ?? []);
  wipeStatus.textContent = "";
  messageAnnouncement.textContent = "";
  renderDirectory();
  render();
  messages.scrollTop = messages.scrollHeight;
  text.focus();
}

function closeChats(names: string[]) {
  for (const contact of names) {
    sendingTransfers.get(contact)?.abort();
    for (const [id, transfer] of incomingTransfers) {
      if (transfer.contact === contact) discardIncomingTransfer(id);
    }
    for (const message of conversations.get(contact) ?? []) message.file?.bytes.fill(0);
    conversations.delete(contact);
  }
  if (names.includes(selected)) {
    selected = "";
    text.value = "";
    messageAnnouncement.textContent = "";
  }
  renderDirectory();
  render();
  wipeStatus.textContent = names.length === 1 && names[0] ? `Local transcript cleared for ${names[0]}.` : "Local transcripts cleared.";
  element("chats-title", HTMLHeadingElement).focus();
}

function renderDirectory() {
  directoryList.replaceChildren();
  if (!home.hidden) renderHome();
  element("session-info", HTMLElement).hidden = !conversations.size;
  const empty = contacts.size === 0;
  element("first-chat", HTMLElement).hidden = !empty;
  search.hidden = empty;
  element("filters", HTMLElement).hidden = empty;
  element("close-all", HTMLButtonElement).hidden = !conversations.size;
  if (empty) return;
  const query = search.value.trim().toLocaleLowerCase();
  for (const active of [true, false]) {
    if ((active && filter === "contacts") || (!active && filter === "active")) continue;
    const group = [...contacts].filter(([contact]) =>
      (filter === "contacts" || conversations.has(contact) === active) && contact.toLocaleLowerCase().includes(query));
    if (!group.length && filter === "all" && !query) continue;
    const heading = document.createElement("h2");
    heading.textContent = active ? "Active sessions" : "Trusted contacts";
    directoryList.append(heading);
    if (!group.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = query ? "No matches." : active ? "No open sessions." : "No contacts to show.";
      directoryList.append(empty);
    }
    for (const [contact, key] of group) {
      const row = document.createElement("div");
      row.className = "contact-row";
      const avatar = document.createElement("span");
      avatar.className = "avatar";
      avatar.setAttribute("aria-hidden", "true");
      avatar.textContent = initials(contact);
      const identity = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = contact;
      const badge = document.createElement("small");
      badge.textContent = `Key ${key}`;
      identity.append(title, badge);
      const open = document.createElement("button");
      open.type = "button";
      open.className = "secondary";
      open.textContent = active ? "Open" : "Chat";
      open.setAttribute("aria-label", `Open chat with ${contact}`);
      open.addEventListener("click", () => { showChat(contact); });
      row.append(avatar, identity, open);
      directoryList.append(row);
    }
  }
  element("close-all", HTMLButtonElement).disabled = !conversations.size;
}

const attachmentWarning = element("attachment-warning", HTMLParagraphElement);
let attachmentWarningTimer: number | undefined;

function clearAttachmentWarning() {
  window.clearTimeout(attachmentWarningTimer);
  attachmentWarning.hidden = true;
  attachmentWarning.textContent = "";
}

function render() {
  if (selected !== renderedContact) {
    clearAttachmentWarning();
    cancelRecording();
    stopPlayback();
    closePreview();
    fileForm.reset();
    setPicker(false);
    messages.replaceChildren();
    renderedContact = selected;
  }
  chat.hidden = !selected;
  document.body.classList.toggle("in-chat", Boolean(selected));
  panelToggle.hidden = !selected;
  const emptyChat = !conversations.get(selected)?.length;
  element("first-message", HTMLElement).hidden = !emptyChat;
  messages.hidden = emptyChat;
  element("greeting", HTMLHeadingElement).textContent = `Say hello to ${selected}`;
  workspace.classList.toggle("chat-open", Boolean(selected));
  workspace.classList.toggle("panel-open", Boolean(selected && panelOpen));
  panel.inert = Boolean(selected && !panelOpen);
  chat.inert = Boolean(selected && panelOpen);
  panelToggle.setAttribute("aria-expanded", String(Boolean(selected && panelOpen)));
  panelHide.hidden = !selected;
  element("conversation-title", HTMLHeadingElement).textContent = selected;
  element("chat-avatar", HTMLSpanElement).textContent = initials(selected);
  element("chat-key", HTMLElement).textContent = `Key ${contacts.get(selected) ?? ""}`;
  const thread = conversations.get(selected);
  if (thread && messages.childElementCount < thread.length) {
    const atEnd = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 32;
    const additions = thread.slice(messages.childElementCount);
    messages.append(...additions.map(messageRow));
    if (atEnd || additions.at(-1)?.state) messages.scrollTop = messages.scrollHeight;
  }
  sendButton.disabled = !selected || sendButton.form?.getAttribute("aria-busy") === "true";
  addButton.disabled = accept.getAttribute("aria-busy") === "true"
    || !reviewedInvite || !matchesFingerprint(fingerprintInput.value, reviewedInvite.fingerprint);
}

const deliveryLabels = new WeakMap<Message, HTMLElement>();

function messageRow(message: Message) {
  const item = document.createElement("li");
  const body = document.createElement("span");
  body.textContent = message.text;
  item.append(body);
  const file = message.file;
  if (file) {
    const open = document.createElement("button");
    open.type = "button";
    open.className = "secondary";
    const voice = file.name === voiceFilename;
    open.textContent = voice ? "Play voice note" : `Open ${file.name}`;
    open.addEventListener("click", () => { if (voice) playNote(file); else openFile(file); });
    item.append(open);
  }
  if (message.state || message.outgoing) item.className = "sent";
  if (message.state) {
    const label = document.createElement("small");
    label.className = "message-state";
    label.textContent = deliveryStates[message.state];
    item.append(label);
    deliveryLabels.set(message, label);
  }
  const time = document.createElement("time");
  time.dateTime = new Date(message.time).toISOString();
  time.textContent = new Date(message.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  item.append(time);
  return item;
}

function setDelivery(message: Message, state: MessageState) {
  message.state = state;
  const label = deliveryLabels.get(message);
  if (label) label.textContent = deliveryStates[state];
}

function addMessage(contact: string, message: Message) {
  const isNew = !conversations.has(contact);
  const conversation = conversations.get(contact) ?? [];
  conversation.push(message);
  conversations.set(contact, conversation);
  if (isNew) renderDirectory();
  render();
}

function showIncomingFile(contact: string, file: InlineFile) {
  addMessage(contact, { text: "", file, time: Date.now() });
  if (contact === selected) messageAnnouncement.textContent = file.name === voiceFilename
    ? "New voice note from " + contact : "New attachment from " + contact + ": " + file.name;
}

function updateOutgoing(message: OutgoingTextStatus) {
  const existing = conversations.get(message.contactId)?.find((entry) => entry.envelopeId === message.envelopeId);
  if (!existing) {
    const thread = conversations.get(message.contactId);
    if (message.state !== "queued" || !thread || (!message.text && !message.file)) return;
    if (message.file && pendingFiles.get(message.file) !== thread) return;
    addMessage(message.contactId, {
      time: Date.now(),
      ...(message.file ? { file: message.file } : {}),
      text: message.text, envelopeId: message.envelopeId, identityHash: message.identityHash, state: message.state,
    });
  } else if (existing.state !== "delivered" && (message.state !== "queued" || existing.state === "queued")) {
    setDelivery(existing, message.state);
  }
}

function recordDelivery(envelopeId: string, identityHash: string) {
  for (const thread of conversations.values()) {
    const message = thread.find((item) => item.envelopeId === envelopeId && item.identityHash === identityHash);
    if (message) {
      setDelivery(message, "delivered");
      return;
    }
  }
}

async function refreshContacts(store: IndexedDbTier1Store) {
  contacts.clear();
  for (const contact of await store.listContacts()) {
    contacts.set(contact.contactId, computeIdentityTupleHash(contact.identity).slice(0, 8).toUpperCase());
  }
  renderDirectory();
}

function busy(control: HTMLFormElement | HTMLButtonElement, work: () => void | Promise<void>) {
  if (control.getAttribute("aria-busy") === "true") return;
  const focused = document.activeElement;
  const buttons = control instanceof HTMLButtonElement ? [control] : [...control.querySelectorAll("button")];
  control.setAttribute("aria-busy", "true");
  for (const button of buttons) button.disabled = true;
  alert.hidden = true;
  async function run() {
    try {
      await work();
    } catch (error) {
      alert.textContent = error instanceof Error ? error.message : "The operation failed";
      alert.hidden = false;
    } finally {
      control.removeAttribute("aria-busy");
      for (const button of buttons) button.disabled = false;
      render();
      if (focused instanceof HTMLButtonElement && buttons.includes(focused) && document.activeElement === document.body) {
        focused.focus();
      }
    }
  }
  void run();
}

async function openVault(secret: string, backupFile?: File, enrollment?: { id?: ArrayBuffer; name: string; planet: string }, expectedCredential?: ArrayBuffer) {
  status.textContent = "Opening vault…";
  let store: IndexedDbTier1Store | undefined;
  let connection: RelayConnection | undefined;
  try {
    const origin = window.location.origin;
    const profile = backupFile && await openBackup(backupFile, secret, origin);
    store = await IndexedDbTier1Store.open(secret, enrollment, expectedCredential);
    if (profile) await store.beginRecovery(profile.identity, profile.contacts, profile.bundleSeq, profile.displayName, profile.planet);
    const directory = new HttpDirectoryClient({ origin, store });
    const client = new OrbitClient({
      relayUrl: origin.replace(/^https:/, "wss:"), relayOrigin: origin, directory, store,
      onMessage: (message) => {
        addMessage(message.fromContactId, { text: message.text, time: Date.now() });
        if (message.fromContactId === selected) {
          messageAnnouncement.textContent = `New message from ${message.fromContactId}: ${message.text}`;
        }
      },
      onOutgoingText: updateOutgoing,
      onFile: showIncomingFile,
      onFilePart: (contact, sessionId, part) => {
        try {
          const file = assemblePart(contact, sessionId, part);
          if (file) showIncomingFile(contact, file);
        } finally {
          part.bytes.fill(0);
        }
      },
      retainOutboxText: false,
      onDeliveryReceipt: recordDelivery,
      onOwnerClose: (code) => { connection?.ownerClosed(code); },
      onOutboxReady: () => { connection?.flushNow(); },
      sendDeliveryReceipts: () => receipts.checked,
    });
    const recoveryMinSeq = store.getRecoveryMinSeq();
    const identity = await store.getIdentity();
    if (identity && recoveryMinSeq !== undefined) {
      const minBundleSeq = Math.max(recoveryMinSeq, (await store.getBundleSecrets())?.bundleSeq ?? 0);
      const fresh = restorePrekeyBundle(identity, { minBundleSeq, numOpks: 0, numPqOt: 0 });
      await store.setBundleSecrets(fresh.secrets);
      await directory.publishBundle(fresh.publicBundle);
      await store.finishRecovery();
      element("recovery-notice", HTMLParagraphElement).hidden = false;
    } else if (!identity) {
      await client.initNewAccount();
    }
    await refreshContacts(store);
    connection = new RelayConnection(client, (state) => {
      status.textContent = state;
      status.classList.toggle("connected", state === "Connected");
    });
    unlocked = { client, directory, store, connection };
    displayName.value = store.getDisplayName();
    document.body.dataset["planet"] = store.getPlanet();
    element("home-title", HTMLHeadingElement).textContent = displayName.value ? `Welcome, ${displayName.value}` : "Your orbit";
    element("recovery-shortcut", HTMLButtonElement).hidden = !enrollment?.name && !(method instanceof ArrayBuffer);
    newChat.hidden = false;
    homeButton.disabled = false;
    element("locked", HTMLElement).hidden = true;
    element("workspace", HTMLDivElement).hidden = false;
    lock.hidden = false;
    connection.refresh();
    if (linkedInvite) {
      const uri = linkedInvite;
      linkedInvite = undefined;
      reviewInvite(uri);
    } else {
      if (profile) element("chats-title", HTMLHeadingElement).focus();
      else showHome();
    }

  } catch (error) {
    connection?.stop();
    unlocked = undefined;
    await store?.close();
    status.textContent = "Vault locked";
    throw error;
  }
}

const passkeyForm = element("passkey-form", HTMLFormElement);
const profileName = element("profile-name", HTMLInputElement);
const choosePassphrase = element("choose-passphrase", HTMLButtonElement);
choosePassphrase.addEventListener("click", () => {
  unlockForm.hidden = !unlockForm.hidden;
  choosePassphrase.setAttribute("aria-expanded", String(!unlockForm.hidden));
  if (!unlockForm.hidden) passphrase.focus();
});
let method: Awaited<ReturnType<typeof IndexedDbTier1Store.unlockMethod>>;
void IndexedDbTier1Store.unlockMethod().then((value) => {
  method = value;
  unlockForm.hidden = value !== "passphrase";
  const help = element("unlock-help", HTMLParagraphElement);
  help.hidden = false;
  const available = typeof PublicKeyCredential !== "undefined" && window.isSecureContext;
  element("profile-setup", HTMLDivElement).hidden = value !== "new";
  passkeyForm.hidden = value === "passphrase" || !available;
  if (value instanceof ArrayBuffer) {
    profileName.disabled = true;
    element("passkey-action", HTMLButtonElement).textContent = "Unlock Orbit";
    help.textContent = available
      ? "Use your passkey to open this vault." : "Open this vault in a passkey-compatible browser.";
  } else if (value === "new") {
    element("welcome-title", HTMLHeadingElement).textContent = "Get started";
    help.textContent = available
      ? "Confirm with your device. Its credential manager may sync your passkey."
      : "Choose a vault passphrase of at least 12 characters.";
    passphrase.autocomplete = "new-password";
    unlockForm.hidden = available;
    choosePassphrase.hidden = !available;
  }
}).catch(() => { status.textContent = "Browser storage unavailable"; });

function chosenPlanet() {
  return document.querySelector<HTMLInputElement>("input[name=planet]:checked")?.value ?? "sand";
}
element("profile-colors", HTMLFieldSetElement).addEventListener("change", () => { document.body.dataset["planet"] = chosenPlanet(); });
passkeyForm.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(passkeyForm, async () => {
    if (method instanceof ArrayBuffer) return openVault(await unlockWithPasskey(method), undefined, undefined, method);
    const name = profileName.value.trim();
    if (!name || method !== "new") throw new Error("Enter a name for your invites.");
    const { id, secret } = await createPasskey(name);
    await openVault(secret, undefined, { id, name, planet: chosenPlanet() });
  });
});

element("recovery-shortcut", HTMLButtonElement).addEventListener("click", () => {
  element("browse", HTMLButtonElement).click();
  const form = element("backup", HTMLFormElement);
  const details = form.closest("details");
  if (details) details.open = true;
  element("backup-password", HTMLInputElement).focus();
});

unlockForm.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(unlockForm, () => {
    const secret = passphrase.value;
    passphrase.value = "";
    const profile = method === "new" ? { name: profileName.value.trim(), planet: chosenPlanet() } : undefined;
    return openVault(secret, undefined, profile);
  });
});

const restoreForm = element("restore", HTMLFormElement);
restoreForm.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(restoreForm, async () => {
    const file = element("backup-file", HTMLInputElement).files?.[0];
    const password = element("restore-password", HTMLInputElement);
    const secret = password.value;
    password.value = "";
    if (!file) throw new Error("Choose an Orbit backup file");
    await openVault(secret, file);
    restoreForm.reset();
  });
});

const backupForm = element("backup", HTMLFormElement);
backupForm.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(backupForm, async () => {
    if (!unlocked) return;
    const password = element("backup-password", HTMLInputElement);
    const confirmation = element("backup-confirmation", HTMLInputElement);
    const secret = password.value;
    const matches = secret === confirmation.value;
    backupForm.reset();
    const result = element("backup-status", HTMLParagraphElement);
    result.textContent = "";
    if (!matches || secret.length < 12) throw new Error("Enter the same backup passphrase in both fields");
    const encrypted = await sealBackup(unlocked.store, secret, window.location.origin);
    const href = URL.createObjectURL(new Blob([Uint8Array.from(encrypted)], { type: "application/octet-stream" }));
    try {
      const link = document.createElement("a");
      link.href = href;
      link.download = "orbit-vault.orbitbackup";
      link.click();
      result.textContent = "Encrypted backup downloaded";
      element("recovery-shortcut", HTMLButtonElement).hidden = true;
    } finally {
      setTimeout(() => { URL.revokeObjectURL(href); }, 1000);
    }
  });
});


function clearReview() {
  reviewedInvite = undefined;
  accept.reset();
  fingerprintInput.removeAttribute("aria-invalid");
  fingerprintStatus.textContent = "";
  accept.hidden = true;
  render();
}

function reviewInvite(input: string) {
  showDirectory();
  selected = "";
  text.value = "";
  messageAnnouncement.textContent = "";
  clearReview();
  returnInvite.hidden = true;
  const { uri, invite } = readInvite(input, window.location.origin);
  const fingerprint = inviteFingerprint(invite);
  reviewedInvite = { uri, fingerprint };
  const label = invite.label?.trim().slice(0, 80);
  element("invite-sender", HTMLParagraphElement).textContent = label
    ? `Name on the invite: ${label}`
    : "The sender did not include a name.";
  element("invite-fingerprint", HTMLOutputElement).textContent = formatFingerprint(fingerprint);
  name.value = label ?? "";
  addContact.open = true;
  accept.hidden = false;
  element("verify-title", HTMLHeadingElement).focus();
  render();
}

function readLinkedInvite() {
  if (!new URLSearchParams(window.location.hash.slice(1)).has("invite")) return;
  const link = window.location.href;
  // Remove the bearer token from the current history entry before any directory lookup.
  window.history.replaceState(null, "", "/");
  linkedInvite = undefined;
  alert.hidden = true;
  const notice = element("invite-pending", HTMLParagraphElement);
  notice.hidden = true;
  try {
    const { uri } = readInvite(link, window.location.origin);
    if (unlocked) {
      reviewInvite(uri);
    } else {
      linkedInvite = uri;
      notice.hidden = false;
    }
  } catch (error) {
    alert.textContent = error instanceof Error ? error.message : "Invalid invite";
    alert.hidden = false;
  }
}

readLinkedInvite();
window.addEventListener("hashchange", readLinkedInvite);

const qrDetails = element("qr-disclosure", HTMLDetailsElement);
qrDetails.addEventListener("toggle", () => {
  if (qrDetails.open && inviteOutput.value) drawInvite(element("invite-qr", HTMLCanvasElement), inviteOutput.value);
});
makeInvite.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(makeInvite, async () => {
    if (!unlocked) return;
    const sender = displayName.value.trim();
    if (!sender) throw new Error("Enter the name your contact knows you by");
    const token = randomBytes(32);
    await unlocked.directory.issueDeliveryToken(token);
    const uri = await unlocked.client.createInvite(token, sender);
    qrDetails.open = false;
    inviteOutput.value = makeInviteLink(uri, window.location.origin);
    qrDetails.hidden = inviteOutput.value.length > 2953; // Maximum payload of a byte-mode QR at level L.
    const { invite } = readInvite(uri, window.location.origin);
    ownFingerprint.value = formatFingerprint(inviteFingerprint(invite));
    copyLinkStatus.textContent = "";
    copyFingerprintStatus.textContent = "";
    element("share-card", HTMLElement).hidden = false;
    if (document.activeElement === document.body || makeInvite.contains(document.activeElement)) inviteOutput.focus();
  });
});

function copyValue(buttonId: string, field: HTMLTextAreaElement, feedback: HTMLParagraphElement, label: string) {
  const button = element(buttonId, HTMLButtonElement);
  button.addEventListener("click", () => {
    busy(button, async () => {
      try {
        await navigator.clipboard.writeText(field.value);
      } catch {
        field.focus();
        field.select();
        feedback.textContent = "Press Ctrl+C or Command+C, or touch and hold the field and choose Copy.";
        return;
      }
      feedback.textContent = `${label} copied`;
    });
  });
}

copyValue("copy-link", inviteOutput, copyLinkStatus, "Invite link");
copyValue("copy-fingerprint", ownFingerprint, copyFingerprintStatus, "Fingerprint");

const reviewForm = element("review-invite", HTMLFormElement);
reviewForm.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(reviewForm, () => {
    reviewInvite(inviteInput.value);
  });
});
inviteInput.addEventListener("input", clearReview);
element("cancel-review", HTMLButtonElement).addEventListener("click", () => {
  clearReview();
  inviteInput.value = "";
  inviteInput.focus();
});
fingerprintInput.addEventListener("input", () => {
  const entered = Boolean(fingerprintInput.value.trim() && reviewedInvite);
  const match = reviewedInvite && matchesFingerprint(fingerprintInput.value, reviewedInvite.fingerprint);
  fingerprintInput.setAttribute("aria-invalid", String(entered && !match));
  fingerprintStatus.textContent = entered ? (match ? "Fingerprints match" : "Fingerprints do not match") : "";
  render();
});

accept.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(accept, async () => {
    const pending = reviewedInvite;
    if (!unlocked || !pending || !matchesFingerprint(fingerprintInput.value, pending.fingerprint)) return;
    const contact = name.value.trim();
    if (!contact) throw new Error("Enter a contact name");
    if (await unlocked.store.getContact(contact)) throw new Error("That contact name is already in use");
    await unlocked.client.acceptInvite(contact, pending.uri);
    inviteInput.value = "";
    clearReview();
    returnInvite.hidden = false;
    lastAdded = contact;
    await refreshContacts(unlocked.store);
    if (document.activeElement === document.body) shareBack.focus();
  });
});
shareBack.addEventListener("click", () => {
  shareInvite.open = true;
  displayName.focus();
});
element("go-to-conversation", HTMLButtonElement).addEventListener("click", () => {
  addContact.open = false;
  shareInvite.open = false;
  showChat(lastAdded);
});

const send = element("send", HTMLFormElement);
async function queueChatFile(contact: string, thread: Message[], file: InlineFile) {
  if (!unlocked || selected !== contact || conversations.get(contact) !== thread) return;
  pendingFiles.set(file, thread);
  try {
    await unlocked.client.queueFile(contact, file);
  } finally {
    pendingFiles.delete(file);
  }
}
async function queueLargeFile(contact: string, thread: Message[], file: InlineFile) {
  const client = unlocked?.client;
  if (!client) return;
  const transfer = new AbortController();
  sendingTransfers.set(contact, transfer);
  const transferId = randomBytes(16);
  let queued = false;
  try {
    for (let offset = 0; offset < file.bytes.length; offset += FILE_PART_BYTES) {
      await client.queueFilePart(contact, {
        name: file.name, totalBytes: file.bytes.length, transferId, index: offset / FILE_PART_BYTES,
        bytes: file.bytes.subarray(offset, offset + FILE_PART_BYTES),
      }, transfer.signal);
    }
    if (conversations.get(contact) === thread && !transfer.signal.aborted) {
      addMessage(contact, { file, time: Date.now(), text: "", outgoing: true });
      queued = true;
    }
  } catch (error) {
    if (!transfer.signal.aborted) throw error;
  } finally {
    sendingTransfers.delete(contact);
    if (!queued) file.bytes.fill(0);
  }
}

const cancelRecording = bindVoiceRecorder(element("voice-hold", HTMLButtonElement), element("voice-status", HTMLElement), async (bytes) => {
  const thread = conversations.get(selected);
  if (thread) await queueChatFile(selected, thread, { name: voiceFilename, bytes });
});
fileForm.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(fileForm, async () => {
    const contact = selected;
    const thread = conversations.get(contact);
    const source = fileInput.files?.[0];
    if (!thread || !source) return;
    clearAttachmentWarning();
    if (source.size > MAX_TRANSFER_FILE_BYTES) {
      attachmentWarning.textContent = "Files must be 2 MiB or smaller";
      attachmentWarning.hidden = false;
      attachmentWarningTimer = window.setTimeout(clearAttachmentWarning, 3500);
      return;
    }
    const file = { name: source.name, bytes: new Uint8Array(await source.arrayBuffer()) };
    if (selected !== contact || conversations.get(contact) !== thread) {
      file.bytes.fill(0);
      return;
    }
    if (file.bytes.length > MAX_INLINE_FILE_BYTES) await queueLargeFile(contact, thread, file);
    else await queueChatFile(contact, thread, file);
    if (selected === contact && conversations.get(contact) === thread) {
      fileForm.reset();
      setPicker(false);
      text.focus();
    }
  });
});
send.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(send, async () => {
    if (!unlocked || !selected || !text.value.trim()) return;
    const contact = selected;
    const message = text.value;
    await unlocked.client.queueText(contact, message);
    if (text.value === message) text.value = "";
    if (document.activeElement === document.body) text.focus();
  });
});

const optionsDialog = element("chat-options", HTMLDialogElement);
element("preferences", HTMLButtonElement).addEventListener("click", () => { optionsDialog.showModal(); });
element("options-done", HTMLButtonElement).addEventListener("click", () => { optionsDialog.close(); });
search.addEventListener("input", renderDirectory);
function togglePanel() {
  if (!selected) return;
  panelOpen = !panelOpen;
  if (panelOpen) clearAttachmentWarning();
  setPicker(false);
  render();
  if (panelOpen) element("chats-title", HTMLHeadingElement).focus({ preventScroll: true });
  else panelToggle.focus({ preventScroll: true });
}
panelToggle.addEventListener("click", togglePanel);
panelHide.addEventListener("click", togglePanel);
element("panel-backdrop", HTMLButtonElement).addEventListener("click", togglePanel);
panel.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && selected && panelOpen) togglePanel();
});
const filters = document.querySelectorAll<HTMLButtonElement>("[data-filter]");
for (const button of filters) button.addEventListener("click", () => {
  filter = button.dataset["filter"] ?? "all";
  for (const item of filters) item.setAttribute("aria-pressed", String(item === button));
  renderDirectory();
});
newChat.addEventListener("click", () => {
  showDirectory();
  if (selected && !panelOpen) togglePanel();
  shareInvite.open = true;
  displayName.focus();
});
element("close-chat", HTMLButtonElement).addEventListener("click", () => { closeChats([selected]); });
function closeAllChats() {
  const names = new Set(conversations.keys());
  for (const transfer of incomingTransfers.values()) names.add(transfer.contact);
  closeChats([...names]);
}
element("close-all", HTMLButtonElement).addEventListener("click", closeAllChats);
lock.addEventListener("click", () => {
  busy(lock, async () => {
    closeAllChats();
    selected = "";
    text.value = "";
    messageAnnouncement.textContent = "";
    render();
    unlocked?.connection.stop();
    await unlocked?.store.close();
    window.location.reload();
  });
});

window.addEventListener("online", () => { unlocked?.connection.refresh(); });
window.addEventListener("offline", () => { unlocked?.connection.refresh(); });
