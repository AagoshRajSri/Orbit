/**
 * P3a Opaque-Payload WebSocket Loopback Benchmark (`ws` baseline).
 * Zero relay feature code; measures raw `ws` binary framing on 127.0.0.1.
 *
 * Usage: node docs/benchmarks/ws-loopback-bench.mjs
 */
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { WebSocket, WebSocketServer } from "ws";

const HEADER_BYTES = 8;
const SIZES = [256, 1024, 4096, 16384];

function makeFrame(reqId, payloadSize) {
  const buf = Buffer.allocUnsafe(HEADER_BYTES + payloadSize);
  buf[0] = 0x01; // version
  buf[1] = 0x10; // SEND-shaped opaque opcode
  buf[2] = 0x00; // flags
  buf[3] = 0x00; // reserved
  buf.writeUInt32BE(reqId >>> 0, 4);
  randomBytes(payloadSize).copy(buf, HEADER_BYTES);
  return buf;
}

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function startEchoServer() {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
    wss.on("connection", (ws) => {
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          ws.send(data, { binary: true });
        }
      });
    });
    wss.on("listening", () => {
      const addr = wss.address();
      resolve({ wss, url: `ws://127.0.0.1:${addr.port}` });
    });
  });
}

async function benchLatency(url, payloadSize, count = 1000) {
  const ws = new WebSocket(url, { perMessageDeflate: false });
  await new Promise((r) => ws.once("open", r));

  // Warmup
  for (let i = 0; i < 50; i++) {
    const frame = makeFrame(i, payloadSize);
    await new Promise((resolve) => {
      ws.once("message", () => resolve());
      ws.send(frame, { binary: true });
    });
  }

  const samples = new Array(count);
  for (let i = 0; i < count; i++) {
    const frame = makeFrame(i, payloadSize);
    const t0 = performance.now();
    await new Promise((resolve) => {
      ws.once("message", () => resolve());
      ws.send(frame, { binary: true });
    });
    samples[i] = performance.now() - t0;
  }

  ws.close();
  await new Promise((r) => ws.once("close", r));
  samples.sort((a, b) => a - b);
  return {
    payloadSize,
    count,
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    p99Ms: percentile(samples, 99),
    maxMs: samples[samples.length - 1],
  };
}

async function benchThroughput(url, payloadSize, totalMsgs = 5000, windowSize = 64) {
  const ws = new WebSocket(url, { perMessageDeflate: false });
  await new Promise((r) => ws.once("open", r));

  const template = makeFrame(1, payloadSize);
  let sent = 0;
  let received = 0;

  const t0 = performance.now();
  await new Promise((resolve) => {
    const pump = () => {
      while (sent - received < windowSize && sent < totalMsgs) {
        template.writeUInt32BE(sent, 4);
        ws.send(template, { binary: true });
        sent++;
      }
    };
    ws.on("message", () => {
      received++;
      if (received >= totalMsgs) {
        resolve();
        return;
      }
      pump();
    });
    pump();
  });
  const elapsedSec = (performance.now() - t0) / 1000;
  ws.close();
  await new Promise((r) => ws.once("close", r));

  const msgsPerSec = totalMsgs / elapsedSec;
  const mibPerSec = (totalMsgs * (HEADER_BYTES + payloadSize)) / (1024 * 1024) / elapsedSec;
  return { payloadSize, totalMsgs, elapsedSec, msgsPerSec, mibPerSec };
}

async function benchConnections(url, targetConns = 500) {
  if (global.gc) global.gc();
  const memBefore = process.memoryUsage();
  const sockets = [];

  const t0 = performance.now();
  for (let i = 0; i < targetConns; i++) {
    const ws = new WebSocket(url, { perMessageDeflate: false });
    await new Promise((r) => ws.once("open", r));
    sockets.push(ws);
  }
  const connectMs = performance.now() - t0;

  if (global.gc) global.gc();
  const memAfter = process.memoryUsage();
  const rssDeltaKbPerConn = (memAfter.rss - memBefore.rss) / 1024 / targetConns;
  const heapDeltaKbPerConn = (memAfter.heapUsed - memBefore.heapUsed) / 1024 / targetConns;

  await Promise.all(
    sockets.map(
      (ws) =>
        new Promise((r) => {
          ws.once("close", r);
          ws.close();
        })
    )
  );
  return { targetConns, connectMs, rssDeltaKbPerConn, heapDeltaKbPerConn };
}

async function benchBackpressure() {
  return new Promise((resolve) => {
    let serverSocket;
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
    wss.on("connection", (ws) => {
      serverSocket = ws;
      // Pause underlying socket to simulate slow consumer
      ws._socket.pause();
    });
    wss.on("listening", () => {
      const addr = wss.address();
      const client = new WebSocket(`ws://127.0.0.1:${addr.port}`, { perMessageDeflate: false });
      client.on("open", () => {
        const chunk = makeFrame(99, 16384);
        let peakBuffered = 0;
        let sentCount = 0;
        const highWater = 65536;
        // Send until client.bufferedAmount exceeds highWater
        while (client.bufferedAmount <= highWater && sentCount < 256) {
          client.send(chunk, { binary: true });
          sentCount++;
          if (client.bufferedAmount > peakBuffered) peakBuffered = client.bufferedAmount;
        }
        // Resume server socket and verify drain
        serverSocket._socket.resume();
        const checkDrain = setInterval(() => {
          if (client.bufferedAmount === 0) {
            clearInterval(checkDrain);
            client.close();
            wss.close(() => {
              resolve({ sentCount, peakBufferedBytes: peakBuffered, drainedToZero: true });
            });
          }
        }, 10);
      });
    });
  });
}

async function main() {
  const { wss, url } = await startEchoServer();
  const results = {
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    timestamp: new Date().toISOString(),
    latency: [],
    throughput: [],
    connections: null,
    backpressure: null,
  };

  for (const size of SIZES) {
    results.latency.push(await benchLatency(url, size));
  }
  for (const size of SIZES) {
    results.throughput.push(await benchThroughput(url, size));
  }
  results.connections = await benchConnections(url, 500);
  await new Promise((r) => wss.close(r));
  results.backpressure = await benchBackpressure();

  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

