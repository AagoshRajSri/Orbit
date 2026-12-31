import { MAX_INLINE_FILE_BYTES } from "@orbit/core";

export const voiceFilename = "orbit-voice-note.webm";
export const voiceMime = "audio/webm;codecs=opus";
const idle = "";

/** A hold owns its permission request, recorder, timeout and pending result. */
export function bindVoiceRecorder(button: HTMLButtonElement, status: HTMLElement, send: (bytes: Uint8Array) => Promise<void>) {
  type Hold = {
    input: number | string;
    timer: number;
    recorder?: MediaRecorder;
    result?: Promise<Blob>;
    released?: boolean;
  };
  let current: Hold | undefined;

  function stop(hold: Hold) {
    window.clearTimeout(hold.timer);
    if (hold.recorder?.state === "recording") hold.recorder.stop();
    hold.recorder?.stream.getTracks().forEach((track) => { track.stop(); });
  }
  function cancel(message = idle) {
    if (current) stop(current);
    current = undefined;
    button.setAttribute("aria-pressed", "false");
    status.textContent = message;
  }
  async function record(hold: Hold) {
    try {
      if (!("mediaDevices" in navigator) || typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported(voiceMime)) {
        throw new Error("Voice recording is unavailable in this browser.");
      }
      status.textContent = "Allow microphone access and keep holding.";
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
      if (current !== hold) {
        stream.getTracks().forEach((track) => { track.stop(); });
        return;
      }
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(stream, { mimeType: voiceMime, audioBitsPerSecond: 16000 });
      } catch (error) {
        stream.getTracks().forEach((track) => { track.stop(); });
        throw error;
      }
      hold.recorder = recorder;
      const chunks: Blob[] = [];
      hold.result = new Promise((resolve) => {
        recorder.ondataavailable = (event) => { chunks.push(event.data); };
        recorder.onstop = () => {
          stream.getTracks().forEach((track) => { track.stop(); });
          resolve(new Blob(chunks, { type: voiceMime }));
        };
      });
      recorder.onerror = () => { if (current === hold) cancel("Recording failed. Try again."); };
      recorder.start();
      button.setAttribute("aria-pressed", "true");
      status.textContent = "Recording · release to send or press Escape to discard.";
      hold.timer = window.setTimeout(() => {
        if (current !== hold) return;
        stop(hold);
        status.textContent = "Time limit reached. Release to send or press Escape to discard.";
      }, 10000);
    } catch (error) {
      if (current === hold) cancel(error instanceof Error ? error.message : "Microphone unavailable.");
    }
  }
  function start(input: string | number) {
    if (current) return;
    const hold: Hold = { input, timer: 0 };
    current = hold;
    hold.timer = window.setTimeout(() => { void record(hold); }, 320);
  }
  async function release(input: string | number) {
    const hold = current;
    if (!hold || hold.input !== input || hold.released) return;
    if (!hold.result) { cancel("Hold the mic to record up to 10 seconds. Release to send."); return; }
    hold.released = true;
    stop(hold);
    button.setAttribute("aria-pressed", "false");
    try {
      const blob = await hold.result;
      if (current !== hold) return;
      if (!blob.size || blob.size > MAX_INLINE_FILE_BYTES) throw new Error("Try a shorter voice note.");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (current !== hold) return;
      await send(bytes);
      if (current === hold) cancel();
    } catch (error) {
      if (current === hold) cancel(error instanceof Error ? error.message : "Unable to send voice note.");
    }
  }
  button.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0 || current) return;
    button.setPointerCapture(event.pointerId);
    start(event.pointerId);
  });
  button.addEventListener("pointerup", (event) => { void release(event.pointerId); });
  button.addEventListener("lostpointercapture", (event) => {
    if (current?.input === event.pointerId && !current.released) cancel();
  });
  button.addEventListener("contextmenu", (event) => { event.preventDefault(); });
  button.addEventListener("keydown", (event) => {
    if (event.key === "Escape") cancel();
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (!event.repeat) start(event.key);
  });
  button.addEventListener("keyup", (event) => {
    if (event.key === " " || event.key === "Enter") { event.preventDefault(); void release(event.key); }
  });
  button.addEventListener("blur", () => { if (current && !current.released) cancel(); });
  window.addEventListener("pagehide", () => { cancel(); });
  window.addEventListener("blur", () => { if (current && !current.released) cancel(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) cancel(); });
  return cancel;
}
