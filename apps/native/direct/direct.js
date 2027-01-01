const doc = globalThis.document;
const text = doc.querySelector("#text");
const send = doc.querySelector("#send-button");
const messages = doc.querySelector("#messages");
const status = doc.querySelector("#chat-status");
const post = (value) => {
  if (globalThis.chrome?.webview) globalThis.chrome.webview.postMessage(value);
  else globalThis.OrbitDirect.post(value);
};
doc.querySelector("#end").addEventListener("click", () => post("end"));
doc.querySelector("#send").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!text.value.trim() || send.disabled) return;
  if (new globalThis.TextEncoder().encode(text.value).length > 4096) {
    status.textContent = "Use at most 4096 UTF-8 bytes.";
    return;
  }
  send.disabled = true;
  post("send:" + text.value);
});
globalThis.directMessage = (encoded, outgoing) => {
  const value = new globalThis.TextDecoder().decode(Uint8Array.from(globalThis.atob(encoded), (ch) => ch.charCodeAt(0)));
  const row = doc.createElement("li");
  if (outgoing) row.className = "sent";
  const bubble = doc.createElement("span");
  bubble.textContent = value;
  row.append(bubble);
  if (messages.childElementCount === 128) messages.firstElementChild.remove();
  messages.append(row);
  messages.hidden = false;
  doc.querySelector("#first-message").hidden = true;
  messages.scrollTop = messages.scrollHeight;
  if (outgoing) {
    if (text.value === value) text.value = "";
    send.disabled = false;
  }
};
post("ready");
