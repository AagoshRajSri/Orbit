import { WebSocket, type ClientOptions } from "ws";
import { decodeRelayFrame, type RelayFrame } from "@orbit/relay-protocol";

export function connectWs(url: string, options?: ClientOptions): Promise<{ ws: WebSocket; frames: RelayFrame[]; nextFrame: () => Promise<RelayFrame>; closed: Promise<number> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const frames: RelayFrame[] = [];
    const waiters: Array<(f: RelayFrame) => void> = [];
    let closeResolve!: (code: number) => void;
    const closed = new Promise<number>((res) => {
      closeResolve = res;
    });

    ws.on("message", (data: Buffer) => {
      const frame = decodeRelayFrame(new Uint8Array(data));
      const w = waiters.shift();
      if (w) {
        w(frame);
      } else {
        frames.push(frame);
      }
    });
    ws.on("close", (code) => {
      closeResolve(code);
    });
    ws.on("open", () => {
      resolve({
        ws,
        frames,
        closed,
        nextFrame: () => {
          const existing = frames.shift();
          if (existing) return Promise.resolve(existing);
          return new Promise<RelayFrame>((res) => {
            waiters.push(res);
          });
        },
      });
    });
    ws.on("error", reject);
  });
}
