/**
 * P3a Separate-Process TLS 1.3 Benchmark Runner (Linux WSL2).
 * Measures:
 *   1. `ws` binary vs `ws` JSON vs `Socket.IO` binary over TLS 1.3 (`>= 10` runs, warmup, mean/stddev/p99)
 *   2. Sustained throughput (`ws` binary TLS 1.3, 2 KiB outer bucket)
 *   3. `500` concurrent TLS 1.3 `ws` connections RSS/heap delta
 *   4. Reconnect + drain of `1,000` queued `2 KiB` binary frames over TLS 1.3
 *
 * Usage (inside WSL2 Linux): node --expose-gc docs/benchmarks/p3a-tls-transport-bench.mjs
 */
import { execFileSync, fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { io as ioClient } from "socket.io-client";
import { WebSocket } from "ws";

const RUNS = 10;
const FRAMES_PER_RUN = 500;
const WARMUP_FRAMES = 200;
const PAYLOAD_SIZE = 2048;

function makeBinaryFrame(reqId, payloadSize) {
  const buf = Buffer.allocUnsafe(8 + payloadSize);
  buf[0] = 0x01;
  buf[1] = 0x10;
  buf[2] = 0;
  buf[3] = 0;
  buf.writeUInt32BE(reqId >>> 0, 4);
  randomBytes(payloadSize).copy(buf, 8);
  return buf;
}

function makeJsonFrame(reqId, payloadSize) {
  return JSON.stringify({
    v: 1,
    t: 0x10,
    id: reqId >>> 0,
    p: randomBytes(payloadSize).toString("base64"),
  });
}

function stats(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  const mean = arr.reduce((s, x) => s + x, 0) / arr.length;
  const variance = arr.reduce((s, x) => s + (x - mean) ** 2, 0) / arr.length;
  const stddev = Math.sqrt(variance);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  return { mean, stddev, p50: pct(50), p95: pct(95), p99: pct(99) };
}

function spawnServer(mode, certPath, keyPath) {
  return new Promise((resolve, reject) => {
    const child = fork(
      new URL("./p3a-tls-server.mjs", import.meta.url).pathname,
      [mode, certPath, keyPath],
      { execArgv: ["--expose-gc"], stdio: ["ignore", "pipe", "pipe", "ipc"] }
    );
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d.toString();
      const line = buf.split("\n")[0];
      if (line && line.includes("ready")) {
        const info = JSON.parse(line);
        resolve({ child, port: info.port });
      }
    });
    child.stderr.on("data", (d) => process.stderr.write(d));
    child.on("error", reject);
  });
}

function getServerMem(child) {
  return new Promise((resolve) => {
    const onMsg = (m) => {
      if (m && m.mem) {
        child.off("message", onMsg);
        resolve(m.mem);
      }
    };
    child.on("message", onMsg);
    child.send("mem");
  });
}

async function benchWsLatency(url, isBinary) {
  const ws = new WebSocket(url, { rejectUnauthorized: false, perMessageDeflate: false });
  await new Promise((r) => ws.once("open", r));

  // Warmup
  for (let i = 0; i < WARMUP_FRAMES; i++) {
    const data = isBinary ? makeBinaryFrame(i, PAYLOAD_SIZE) : makeJsonFrame(i, PAYLOAD_SIZE);
    await new Promise((resolve) => {
      ws.once("message", () => resolve());
      ws.send(data, { binary: isBinary });
    });
  }

  const runP50 = [];
  const runP95 = [];
  const runP99 = [];
  const allSamples = [];

  for (let r = 0; r < RUNS; r++) {
    const samples = new Array(FRAMES_PER_RUN);
    for (let i = 0; i < FRAMES_PER_RUN; i++) {
      const data = isBinary ? makeBinaryFrame(i, PAYLOAD_SIZE) : makeJsonFrame(i, PAYLOAD_SIZE);
      const t0 = performance.now();
      await new Promise((resolve) => {
        ws.once("message", () => resolve());
        ws.send(data, { binary: isBinary });
      });
      const dt = performance.now() - t0;
      samples[i] = dt;
      allSamples.push(dt);
    }
    const s = stats(samples);
    runP50.push(s.p50);
    runP95.push(s.p95);
    runP99.push(s.p99);
  }

  ws.close();
  await new Promise((r) => ws.once("close", r));

  return {
    runs: RUNS,
    framesPerRun: FRAMES_PER_RUN,
    aggregate: stats(allSamples),
    runP99Mean: stats(runP99).mean,
    runP99Stddev: stats(runP99).stddev,
    runP50Mean: stats(runP50).mean,
    runP95Mean: stats(runP95).mean,
  };
}

async function benchSocketIoLatency(url) {
  const socket = ioClient(url, {
    transports: ["websocket"],
    rejectUnauthorized: false,
  });
  await new Promise((r) => socket.once("connect", r));

  for (let i = 0; i < WARMUP_FRAMES; i++) {
    const buf = makeBinaryFrame(i, PAYLOAD_SIZE);
    await new Promise((resolve) => socket.emit("opaque", buf, () => resolve()));
  }

  const runP99 = [];
  const allSamples = [];
  for (let r = 0; r < RUNS; r++) {
    const samples = new Array(FRAMES_PER_RUN);
    for (let i = 0; i < FRAMES_PER_RUN; i++) {
      const buf = makeBinaryFrame(i, PAYLOAD_SIZE);
      const t0 = performance.now();
      await new Promise((resolve) => socket.emit("opaque", buf, () => resolve()));
      const dt = performance.now() - t0;
      samples[i] = dt;
      allSamples.push(dt);
    }
    runP99.push(stats(samples).p99);
  }

  socket.disconnect();
  return {
    runs: RUNS,
    framesPerRun: FRAMES_PER_RUN,
    aggregate: stats(allSamples),
    runP99Mean: stats(runP99).mean,
    runP99Stddev: stats(runP99).stddev,
  };
}

async function benchWsThroughput(url, totalMsgs = 5000, windowSize = 64) {
  const ws = new WebSocket(url, { rejectUnauthorized: false, perMessageDeflate: false });
  await new Promise((r) => ws.once("open", r));
  const frame = makeBinaryFrame(1, PAYLOAD_SIZE);

  // Warmup
  for (let i = 0; i < 100; i++) {
    await new Promise((resolve) => {
      ws.once("message", () => resolve());
      ws.send(frame, { binary: true });
    });
  }

  const rates = [];
  for (let r = 0; r < RUNS; r++) {
    let sent = 0;
    let recv = 0;
    const t0 = performance.now();
    await new Promise((resolve) => {
      const pump = () => {
        while (sent - recv < windowSize && sent < totalMsgs) {
          frame.writeUInt32BE(sent, 4);
          ws.send(frame, { binary: true });
          sent++;
        }
      };
      ws.on("message", () => {
        recv++;
        if (recv >= totalMsgs) resolve();
        else pump();
      });
      pump();
    });
    ws.removeAllListeners("message");
    const sec = (performance.now() - t0) / 1000;
    rates.push(totalMsgs / sec);
  }
  ws.close();
  await new Promise((r) => ws.once("close", r));
  return stats(rates);
}

async function benchWsConnectionsAndDrain(url, child, targetConns = 500) {
  const memBefore = await getServerMem(child);
  const sockets = [];
  const t0 = performance.now();
  for (let i = 0; i < targetConns; i++) {
    const ws = new WebSocket(url, { rejectUnauthorized: false, perMessageDeflate: false });
    await new Promise((r) => ws.once("open", r));
    sockets.push(ws);
  }
  const connectTotalMs = performance.now() - t0;
  const memAfter = await getServerMem(child);
  const serverRssDeltaKbPerConn = (memAfter.rss - memBefore.rss) / 1024 / targetConns;

  await Promise.all(
    sockets.map(
      (ws) =>
        new Promise((r) => {
          ws.once("close", r);
          ws.close();
        })
    )
  );

  // Reconnect + drain 1,000 queued 2 KiB frames over TLS 1.3
  const drainTimes = [];
  const frame = makeBinaryFrame(1, PAYLOAD_SIZE);
  for (let r = 0; r < RUNS; r++) {
    const tStart = performance.now();
    const ws = new WebSocket(url, { rejectUnauthorized: false, perMessageDeflate: false });
    await new Promise((res) => ws.once("open", res));
    let recv = 0;
    await new Promise((res) => {
      ws.on("message", () => {
        recv++;
        if (recv >= 1000) res();
      });
      for (let i = 0; i < 1000; i++) {
        ws.send(frame, { binary: true });
      }
    });
    drainTimes.push(performance.now() - tStart);
    ws.close();
    await new Promise((res) => ws.once("close", res));
  }

  return {
    targetConns,
    connectTotalMs,
    serverRssDeltaKbPerConn,
    estimatedConnsPerGiB: serverRssDeltaKbPerConn > 0 ? Math.floor((1024 * 1024) / serverRssDeltaKbPerConn) : null,
    reconnectAndDrain1000Ms: stats(drainTimes),
  };
}

async function main() {
  const certDir = mkdtempSync(join(os.tmpdir(), "orbit-p3a-tls-"));
  const certPath = join(certDir, "cert.pem");
  const keyPath = join(certDir, "key.pem");
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-nodes",
    "-subj",
    "/CN=127.0.0.1",
  ], { stdio: "ignore" });

  const wsSrv = await spawnServer("ws", certPath, keyPath);
  const wsUrl = `wss://127.0.0.1:${wsSrv.port}`;
  const wsBinary = await benchWsLatency(wsUrl, true);
  const wsJson = await benchWsLatency(wsUrl, false);
  const wsThroughput = await benchWsThroughput(wsUrl);
  const wsScaling = await benchWsConnectionsAndDrain(wsUrl, wsSrv.child, 500);
  wsSrv.child.send("shutdown");

  const sioSrv = await spawnServer("socketio", certPath, keyPath);
  const sioUrl = `https://127.0.0.1:${sioSrv.port}`;
  const sioBinary = await benchSocketIoLatency(sioUrl);
  sioSrv.child.send("shutdown");

  rmSync(certDir, { recursive: true, force: true });

  const cpus = os.cpus();
  console.log(
    JSON.stringify(
      {
        env: {
          os: `${os.type()} ${os.release()} (${os.arch()})`,
          node: process.version,
          cpuModel: cpus[0]?.model ?? "unknown",
          cpuCores: cpus.length,
          totalRamGiB: Number((os.totalmem() / 1024 / 1024 / 1024).toFixed(2)),
        },
        wsBinary,
        wsJson,
        sioBinary,
        wsThroughputMsgsPerSec: wsThroughput,
        wsScaling,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
