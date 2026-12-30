import { randomBytes, restorePrekeyBundle } from "@orbit/core";
import { HttpDirectoryClient, OrbitClient, type OutgoingTextStatus } from "@orbit/client-sdk/browser";
import { formatFingerprint, inviteFingerprint, makeInviteLink, matchesFingerprint, readInvite } from "./inviteLink.js";
import { openBackup, sealBackup } from "./backup.js";
import { RelayConnection } from "./connection.js";
import { IndexedDbTier1Store } from "./indexedStore.js";

function element<T extends HTMLElement>(id: string, kind: { new(): T }): T {
  const found = document.getElementById(id);
  if (!(found instanceof kind)) throw new Error(`Missing UI element ${id}`);
  return found;
}

const unlockForm = element("unlock", HTMLFormElement);
const passphrase = element("passphrase", HTMLInputElement);
const select = element("contact", HTMLSelectElement);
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
  envelopeId?: string;
  identityHash?: string;
  state?: MessageState;
}
const conversations = new Map<string, Message[]>();
const deliveryStates: Record<MessageState, string> = {
  queued: "Queued", accepted: "Accepted by relay", delivered: "Delivered", expired: "Expired",
};
const receipts = element("send-receipts", HTMLInputElement);
receipts.checked = localStorage.getItem("orbit-send-receipts") !== "off";
receipts.addEventListener("change", () => {
  localStorage.setItem("orbit-send-receipts", receipts.checked ? "on" : "off");
});
let unlocked: { client: OrbitClient; directory: HttpDirectoryClient; store: IndexedDbTier1Store; connection: RelayConnection } | undefined;

function render() {
  element("conversation-title", HTMLHeadingElement).textContent = select.value || "Select a contact";
  messages.replaceChildren(...(conversations.get(select.value) ?? []).map((message) => {
    const item = document.createElement("li");
    const body = document.createElement("span");
    body.textContent = message.text;
    item.append(body);
    if (message.state) {
      item.className = "sent";
      const label = document.createElement("small");
      label.className = `message-state ${message.state}`;
      label.textContent = deliveryStates[message.state];
      item.append(label);
    }
    return item;
  }));
  sendButton.disabled = !select.value || sendButton.form?.getAttribute("aria-busy") === "true";
  addButton.disabled = accept.getAttribute("aria-busy") === "true"
    || !reviewedInvite || !matchesFingerprint(fingerprintInput.value, reviewedInvite.fingerprint);
}

function addMessage(contact: string, message: Message) {
  const conversation = conversations.get(contact) ?? [];
  conversation.push(message);
  conversations.set(contact, conversation);
  render();
}

function updateOutgoing(message: OutgoingTextStatus) {
  const existing = conversations.get(message.contactId)?.find((entry) => entry.envelopeId === message.envelopeId);
  if (!existing) {
    addMessage(message.contactId, {
      text: message.text, envelopeId: message.envelopeId, identityHash: message.identityHash, state: message.state,
    });
  } else if (existing.state !== "delivered" && (message.state !== "queued" || existing.state === "queued")) {
    existing.state = message.state;
    render();
  }
}

function recordDelivery(envelopeId: string, identityHash: string) {
  for (const thread of conversations.values()) {
    const message = thread.find((item) => item.envelopeId === envelopeId && item.identityHash === identityHash);
    if (message) {
      message.state = "delivered";
      render();
      return;
    }
  }
}

async function refreshContacts(store: IndexedDbTier1Store, preferred?: string) {
  const contacts = await store.listContacts();
  select.replaceChildren(...contacts.map((contact) => new Option(contact.contactId, contact.contactId)));
  if (preferred) select.value = preferred;
  render();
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

async function openVault(secret: string, backupFile?: File) {
  status.textContent = "Opening vault…";
  let store: IndexedDbTier1Store | undefined;
  let connection: RelayConnection | undefined;
  try {
    const origin = window.location.origin;
    const profile = backupFile && await openBackup(backupFile, secret, origin);
    store = await IndexedDbTier1Store.open(secret);
    if (profile) await store.beginRecovery(profile.identity, profile.contacts, profile.bundleSeq);
    const directory = new HttpDirectoryClient({ origin, store });
    const client = new OrbitClient({
      relayUrl: origin.replace(/^https:/, "wss:"), relayOrigin: origin, directory, store,
      onMessage: (message) => {
        addMessage(message.fromContactId, { text: message.text });
        if (message.fromContactId === select.value) {
          messageAnnouncement.textContent = `New message from ${message.fromContactId}: ${message.text}`;
        }
      },
      onOutgoingText: updateOutgoing,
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
    connection = new RelayConnection(client, (state) => { status.textContent = state; });
    unlocked = { client, directory, store, connection };
    for (const entry of await store.listOutbox()) {
      if (entry.textDelivery) updateOutgoing({ ...entry.textDelivery, envelopeId: entry.envelopeIdHex, state: "queued" });
    }
    element("locked", HTMLElement).hidden = true;
    element("workspace", HTMLDivElement).hidden = false;
    lock.hidden = false;
    connection.refresh();
    if (linkedInvite) {
      const uri = linkedInvite;
      linkedInvite = undefined;
      reviewInvite(uri);
    } else {
      select.focus();
    }

  } catch (error) {
    connection?.stop();
    unlocked = undefined;
    await store?.close();
    status.textContent = "Vault locked";
    throw error;
  }
}

unlockForm.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(unlockForm, () => {
    const secret = passphrase.value;
    passphrase.value = "";
    return openVault(secret);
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

makeInvite.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(makeInvite, async () => {
    if (!unlocked) return;
    const sender = displayName.value.trim();
    if (!sender) throw new Error("Enter the name your contact knows you by");
    const token = randomBytes(32);
    await unlocked.directory.issueDeliveryToken(token);
    const uri = await unlocked.client.createInvite(token, sender);
    inviteOutput.value = makeInviteLink(uri, window.location.origin);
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
    await refreshContacts(unlocked.store, contact);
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
  text.focus();
});

const send = element("send", HTMLFormElement);
send.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(send, async () => {
    if (!unlocked || !select.value || !text.value.trim()) return;
    const contact = select.value;
    const message = text.value;
    await unlocked.client.queueText(contact, message);
    if (text.value === message) text.value = "";
    if (document.activeElement === document.body) text.focus();
  });
});

select.addEventListener("change", () => {
  messageAnnouncement.textContent = "";
  render();
});
lock.addEventListener("click", () => {
  busy(lock, async () => {
    unlocked?.connection.stop();
    await unlocked?.store.close();
    window.location.reload();
  });
});

window.addEventListener("online", () => { unlocked?.connection.refresh(); });
window.addEventListener("offline", () => { unlocked?.connection.refresh(); });
