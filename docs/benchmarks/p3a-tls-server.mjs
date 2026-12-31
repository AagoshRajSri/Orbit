/**
 * P3a Separate-Process TLS 1.3 Echo Server (`ws` + `Socket.IO`) for Linux WSL2 benchmarks.
 * Zero relay feature code; opaque payloads only.
 */
import { readFileSync } from "node:fs";
import https from "node:https";
import { Server as SocketIOServer } from "socket.io";
import { WebSocketServer } from "ws";

const mode = process.argv[2]; // "ws" | "socketio"
const certPath = process.argv[3];
const keyPath = process.argv[4];

const server = https.createServer({
  cert: readFileSync(certPath),
  key: readFileSync(keyPath),
  minVersion: "TLSv1.3",
});

if (mode === "ws") {
  const wss = new WebSocketServer({ server, perMessageDeflate: false });
  wss.on("connection", (ws) => {
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        ws.send(data, { binary: true });
      } else {
        ws.send(data.toString(), { binary: false });
      }
    });
  });
} else if (mode === "socketio") {
  const io = new SocketIOServer(server, {
    transports: ["websocket"],
    perMessageDeflate: false,
  });
  io.on("connection", (socket) => {
    socket.on("opaque", (payload, ack) => {
      if (typeof ack === "function") ack(payload);
    });
  });
} else {
  throw new Error(`Unknown mode: ${String(mode)}`);
}

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  process.stdout.write(JSON.stringify({ ready: true, port, pid: process.pid }) + "\n");
});

process.on("message", (msg) => {
  if (msg === "mem") {
    if (global.gc) global.gc();
    process.send?.({ mem: process.memoryUsage() });
  } else if (msg === "shutdown") {
    server.close(() => process.exit(0));
  }
});

