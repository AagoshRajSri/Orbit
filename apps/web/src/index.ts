import { randomBytes } from "@orbit/core";
import { HttpDirectoryClient, OrbitClient } from "@orbit/client-sdk/browser";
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
const makeInvite = element("make-invite", HTMLButtonElement);
const sendButton = element("send-button", HTMLButtonElement);
const text = element("text", HTMLInputElement);
const status = element("status", HTMLParagraphElement);
const alert = element("error", HTMLParagraphElement);
const messages = element("messages", HTMLOListElement);
const lock = element("lock", HTMLButtonElement);
const conversations = new Map<string, { text: string; sent: boolean }[]>();
let unlocked: { client: OrbitClient; directory: HttpDirectoryClient; store: IndexedDbTier1Store } | undefined;

function render() {
  element("conversation-title", HTMLHeadingElement).textContent = select.value || "Select a contact";
  messages.replaceChildren(...(conversations.get(select.value) ?? []).map((message) => {
    const item = document.createElement("li");
    item.textContent = message.text;
    if (message.sent) item.className = "sent";
    return item;
  }));
  sendButton.disabled = !select.value;
}

function addMessage(contact: string, message: string, sent: boolean) {
  const conversation = conversations.get(contact) ?? [];
  conversation.push({ text: message, sent });
  conversations.set(contact, conversation);
  render();
}

async function refreshContacts(store: IndexedDbTier1Store, preferred?: string) {
  const contacts = await store.listContacts();
  select.replaceChildren(...contacts.map((contact) => new Option(contact.contactId, contact.contactId)));
  if (preferred) select.value = preferred;
  render();
}

function busy(control: HTMLFormElement | HTMLButtonElement, work: () => Promise<void>) {
  const buttons = control instanceof HTMLButtonElement ? [control] : [...control.querySelectorAll("button")];
  for (const button of buttons) button.disabled = true;
  alert.hidden = true;
  void work().catch((error: unknown) => {
    alert.textContent = error instanceof Error ? error.message : "The operation failed";
    alert.hidden = false;
  }).finally(() => {
    for (const button of buttons) button.disabled = false;
    render();
  });
}

unlockForm.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(unlockForm, async () => {
    status.textContent = "Opening vault…";
    const secret = passphrase.value;
    passphrase.value = "";
    let store: IndexedDbTier1Store | undefined;
    let client: OrbitClient | undefined;
    try {
      store = await IndexedDbTier1Store.open(secret);
      const origin = window.location.origin;
      const directory = new HttpDirectoryClient({ origin, store });
      client = new OrbitClient({
        relayUrl: origin.replace(/^https:/, "wss:"), relayOrigin: origin, directory, store,
        onMessage: (message) => { addMessage(message.fromContactId, message.text, false); },
      });
      if (!await store.getIdentity()) await client.initNewAccount();
      await refreshContacts(store);
      await client.connectOwner();
      unlocked = { client, directory, store };
      element("locked", HTMLElement).hidden = true;
      element("workspace", HTMLDivElement).hidden = false;
      lock.hidden = false;
      status.textContent = "Connected";
      await client.flushOutbox().catch(() => undefined);
      if ((await store.listOutbox()).length) status.textContent = "Connected · outgoing messages queued";
    } catch (error) {
      client?.disconnectOwner();
      await store?.close();
      status.textContent = "Vault locked";
      throw error;
    }
  });
});

makeInvite.addEventListener("click", () => {
  busy(makeInvite, async () => {
    if (!unlocked) return;
    const token = randomBytes(32);
    await unlocked.directory.issueDeliveryToken(token);
    inviteOutput.value = await unlocked.client.createInvite(token);
  });
});

const accept = element("accept", HTMLFormElement);
accept.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(accept, async () => {
    if (!unlocked) return;
    const contact = name.value.trim();
    if (!contact) throw new Error("Enter a contact name");
    if (await unlocked.store.getContact(contact)) throw new Error("That contact name is already in use");
    await unlocked.client.acceptInvite(contact, inviteInput.value.trim());
    accept.reset();
    await refreshContacts(unlocked.store, contact);
  });
});

const send = element("send", HTMLFormElement);
send.addEventListener("submit", (event) => {
  event.preventDefault();
  busy(send, async () => {
    if (!unlocked || !select.value || !text.value.trim()) return;
    const contact = select.value;
    const message = text.value;
    await unlocked.client.sendText(contact, message);
    if ((await unlocked.store.listOutbox()).length) throw new Error("An outgoing message remains queued");
    addMessage(contact, message, true);
    if (text.value === message) text.value = "";
  });
});

select.addEventListener("change", render);
lock.addEventListener("click", () => {
  busy(lock, async () => {
    unlocked?.client.disconnectOwner();
    await unlocked?.store.close();
    window.location.reload();
  });
});
