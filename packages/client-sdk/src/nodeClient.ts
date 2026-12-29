import { WebSocket } from "ws";
import { OrbitClient as PortableOrbitClient, type OrbitClientOptions as PortableOptions } from "./client.js";

export interface OrbitClientOptions extends PortableOptions {
  readonly tlsCa?: string | Buffer;
}

export class OrbitClient extends PortableOrbitClient {
  public constructor(options: OrbitClientOptions) {
    super({
      ...options,
      socketFactory: options.socketFactory ?? ((url) => {
        const socket = new WebSocket(url, { ca: options.tlsCa, handshakeTimeout: 10_000 });
        socket.binaryType = "arraybuffer";
        return {
          send: (bytes) => { socket.send(bytes); },
          close: () => { socket.close(); },
          onMessage: (handler) => { socket.on("message", (bytes) => {
            if (bytes instanceof ArrayBuffer) handler(new Uint8Array(bytes));
          }); },
          onError: (handler) => { socket.on("error", handler); },
          onClose: (handler) => { socket.on("close", handler); },
        };
      }),
    });
  }
}
