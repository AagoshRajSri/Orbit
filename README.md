<div align="center">

<br />

```
   ✦  O  R  B  I  T  ✦
```

### *Where every message is a universe of its own.*

<br />

[![Live App](https://img.shields.io/badge/▶%20Launch%20Orbit-Live-6c3bff?style=for-the-badge&logoColor=white)](https://orbitnexus.vercel.app)
[![Security](https://img.shields.io/badge/Security-Zero--Trust%20v3-ef4444?style=for-the-badge&logo=shield&logoColor=white)](#-security--cryptography)
[![Crypto](https://img.shields.io/badge/Crypto-X3DH%20%2B%20Double%20Ratchet-3b82f6?style=for-the-badge&logo=lock&logoColor=white)](#-cryptographic-stack)
[![Realtime](https://img.shields.io/badge/Realtime-Socket.IO%20%2B%20Redis%20Adapter-22c55e?style=for-the-badge&logo=socket.io&logoColor=white)](#-distributed-systems--performance-engineering)

<br />

> **Orbit is undergoing transformation into a blind-relay, end-to-end encrypted messenger.**  
> Currently built on Express, Socket.IO, Redis, and WebCrypto (X3DH + Double Ratchet). *(Social feed, GraphQL, Spotify, and Next.js SSR have been removed.)*

<br />

[**→ Launch Orbit**](https://orbitnexus.vercel.app) &nbsp;·&nbsp; [**→ Live API**](https://orbit-ajgs.onrender.com) &nbsp;·&nbsp; [**→ GitHub**](https://github.com/AagoshRajSri/Orbit)

</div>

---

<br />

## ✦ What is Orbit?

Most social platforms store your passwords in plain text or basic hashes and degrade under heavy write contention. Orbit does neither.

1. **Passwordless Biometric Identity:** You authenticate by drawing a **Constellation** — a personal star-pattern biometric hashed with Argon2id and a server-side pepper that never touches the database.
2. **Signal-Grade Cryptography:** Private direct communications are encrypted on-device before hitting the network using **X3DH (Extended Triple Diffie-Hellman)** key agreement and the **Double Ratchet** algorithm with Perfect Forward Secrecy (PFS).
3. **Multi-Core Clustered Concurrency:** Engineered across a native multi-core cluster with round-robin process scheduling (`cluster.SCHED_RR`) and in-memory session micro-caching.

<br />

---

<br />

## 🌌 Platform Capabilities

<br />

| ✦ | Capability | Architectural Implementation |
|:--|:--|:--|
| 🔑 | **Constellation Auth** | Gesture star-pattern biometrics. Argon2id + salt + server-side pepper. Single-use nonces in Redis. |
| 🔐 | **End-to-End Encryption** | X3DH handshake + Double Ratchet algorithm. Per-message ratchet keys with AES-256-GCM. |
| 🌐 | **Nexus Groups** | Private community spaces with join codes, E2EE sender keys, and role-based access control. |
| 🛡️ | **Zero-Trust Security** | Hardware device binding, instant session revocation, CSRF double-submit cookies, HPP, and automated IP threat tarpitting. |
| 🎨 | **6 Immersive Themes** | Amoled, Dark Cyberpunk, Pastel, Light, Gamer, Retro — with ambient audio crossfading. |

<br />

---

<br />

## 🚀 Frontend Performance & UI Reliability

To ensure a consumer-grade user experience, the React/Vite client implements aggressive code-splitting via `React.lazy()` and `<Suspense>`, isolating heavy renders (like 3D Canvas and Emoji engines) from the critical render path.

<br />

**Core Web Vitals (Lighthouse CI - 5 Run Median)**

| Metric | Measured Result | Optimization Strategy |
| :--- | :--- | :--- |
| **First Contentful Paint (FCP)** | **974.4 ms** | Critical CSS and JS extraction. |
| **Total Blocking Time (TBT)** | **0.0 ms** | Zero main-thread CPU blocking due to asynchronous chunking. |
| **Cumulative Layout Shift (CLS)** | **0.0002** | Strict CSS grid constraints and absolute-positioned skeleton loaders. |

<br />

**Deterministic E2E Testing (Playwright)**  
The frontend state machine and optimistic UI mutations are strictly validated via concurrent headless browser testing. The critical path (Auth → Virtualized Feed → Optimistic Upvote → Real-time Chat Dispatch) executes with a **0.00% flake rate** under 4-worker concurrent load across 10 continuous repetitions.

<br />

---

<br />

## ⚡ Distributed Systems & Performance Engineering

<br />

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                       16-CORE NODE.JS CLUSTER ARCHITECTURE                  │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                             │
│                 [Incoming HTTP / WebSocket Traffic on :5001]                │
│                                      │                                      │
│                                      ▼                                      │
│               ┌──────────────────────────────────────────────┐              │
│               │ Node.js Primary Cluster Master               │              │
│               │ (cluster.SCHED_RR - Round-Robin Scheduling)  │              │
│               └──────────────────────┬───────────────────────┘              │
│                                      │                                      │
│         ┌───────────┬───────────┬────┴──────┬───────────┬───────────┐       │
│         ▼           ▼           ▼           ▼           ▼           ▼       │
│    ┌─────────┐ ┌─────────┐ ┌─────────┐ ┌─────────┐ ┌─────────┐ ┌─────────┐  │
│    │ Worker 1│ │ Worker 2│ │ Worker 3│ │ Worker 4│ │ Worker...│ │Worker 16│  │
│    └────┬────┘ └────┬────┘ └────┬────┘ └────┬────┘ └────┬────┘ └────┬────┘  │
│         │           │           │           │           │           │       │
│         └───────────┴───────────┼───────────┴───────────┴───────────┘       │
│                                 ▼                                           │
│                ┌─────────────────────────────────┐                          │
│                │ Shared Infrastructure Layer     │                          │
│                │ ─────────────────────────────── │                          │
│                │ • MongoDB Pool: 200 Connections │                          │
│                │ • Redis Adapter: Pub/Sub Mesh   │                          │
│                │ • Auth Cache: 30s Micro-TTL     │                          │
│                │ • Redis Pipeline: 1 Round-Trip  │                          │
│                └─────────────────────────────────┘                          │
└─────────────────────────────────────────────────────────────────────────────┘
```

<br />

### 1. Windows IOCP Hot-Core Elimination (`cluster.SCHED_RR`)
On Windows systems, the default Node.js clustering policy (`SCHED_NONE`) relies on operating system socket handoffs, which frequently results in single-thread hot-core starvation (one core handling 98% of traffic while 15 cores sit idle). Orbit explicitly enforces `cluster.schedulingPolicy = cluster.SCHED_RR` in `src/cluster.js`, distributing incoming TCP handshakes evenly across all 16 cores.

### 2. Mongoose Connection Pool Starvation Fix
Default Mongoose drivers restrict `maxPoolSize` to 10 connections. Under 500 concurrent VUs, 490 requests blocked on the socket queue waiting for an open connection. We upgraded the database pool configuration in `src/lib/db.js`:
```javascript
maxPoolSize: 200,
minPoolSize: 20,
maxIdleTimeMS: 45000,
```

### 3. Redis Pipeline Batching ($N+1$ Query Elimination)
Feed retrieval previously triggered per-post statistics lookups in an asynchronous loop. In `src/controllers/feed.controller.js`, post statistics and individual user vote statuses are bundled into a single batch Redis `pipeline()`, fetching up to 50 posts' metrics in **one network round-trip**.

### 4. Zero-Trust In-Memory Micro-Caching
Under high concurrency, re-verifying active user sessions and system configs against remote MongoDB Atlas on every HTTP request saturates database bandwidth. In `src/middleware/auth.middleware.js`, verified session states, user documents, and system configs are cached in local worker memory with a strict **30-second TTL**, reducing cloud WAN round-trips by over 90%.

<br />

---

<br />

## 🔐 Security & Cryptography

> Orbit treats security as a first-class engineering invariant — not a superficial layer.

<br />

### Cryptographic Pipeline

```
┌─────────────────────────────────────────────────────────────┐
│                    ORBIT CRYPTO PIPELINE                    │
├─────────────────────────────────────────────────────────────┤
│  Key Agreement     →  X3DH (Extended Triple Diffie-Hellman) │
│  Messaging         →  Double Ratchet Algorithm (KDF Chains) │
│  Symmetric Cipher  →  AES-256-GCM (Authenticated Encryption)│
│  Auth Hashing      →  Argon2id + Salt + Server Pepper       │
│  Post-Quantum      →  ML-KEM-768 Hybrid Bundle (Experimental│
│  Signatures        →  ECDSA Curve25519 per device           │
└─────────────────────────────────────────────────────────────┘
```

<br />

### Defense-in-Depth Protections
- **Zero-Password Biometrics:** Star-pattern vectors are canonicalized, hashed with Argon2id, and salted with a server-side pepper stored exclusively in environment memory.
- **Device-Bound Sessions:** JWT claims tie to an immutable `sessionId`. Terminating a session revokes access across all network channels instantly.
- **Replay Protection Nonces:** Biometric challenges issue single-use cryptographic nonces with a 2-minute TTL tracked in Redis.
- **CSRF Double-Submit Protection:** State-mutating endpoints enforce a cryptographically random token cross-verified against `httpOnly=false` headers.
- **ReDoS Mitigation:** All user-supplied search parameters undergo regex character sanitization prior to index evaluation.
- **Adaptive Threat Tarpitting:** Behavioral anomalies and repeated authentication failures invoke progressive IP-level rate-limiting and tarpits.

<br />

---

<br />

## 🏗️ High-Level System Architecture

<br />

```mermaid
graph TD
    Client["⬡ React + Vite Client\n(Zustand · Socket.IO · WebCrypto)"]
    Gateway["⬡ Clustered Gateway\n(16 Cores · Helmet · Rate-Limit · HPP)"]
    Auth["⬡ Auth & Session Middleware\n(JWT · In-Memory 30s Cache · Zero-Trust)"]
    FeedCtrl["⬡ Feed & Thread Controller\n(Cursor Pagination · Redis Pipeline)"]
    VoteEngine["⬡ Redis Lua Voting Engine\n(Single Round-Trip · ZSET Ranks)"]
    Socket["⬡ Socket.IO Server\n(Coalescing Accumulator · Redis Adapter)"]
    Mongo["⬡ MongoDB Atlas\n(Materialized Paths · Pool: 200)"]
    Redis["⬡ Redis State Store\n(Lua Cache · Presence · Dirty Queue)"]
    Worker["⬡ Background Vote Worker\n(Micro-Batched MongoDB Flush)"]

    Client -->|HTTP Authorization| Gateway
    Client <-->|WebSocket bi-directional| Socket
    Gateway --> Auth
    Auth --> FeedCtrl
    FeedCtrl -->|Compound Index Query| Mongo
    FeedCtrl -->|Batch Stats Pipeline| Redis
    FeedCtrl --> VoteEngine
    VoteEngine -->|Atomic Lua Eval| Redis
    Redis -->|Pub/Sub Event| Socket
    Socket -->|Coalesced Metrics Sync| Client
    Redis -.->|Dirty Set| Worker
    Worker -.->|Bulk Write| Mongo
```

<br />

### Technology Stack

#### Frontend Application
- **Runtime & Build:** React 18, Vite, React Router v6
- **State Architecture:** Zustand with atomic selector pattern
- **Realtime Networking:** Socket.IO Client v4
- **Local Cryptography:** Web Crypto API, IndexedDB secure key store
- **Styling & Assets:** Vanilla CSS custom design tokens, Lucide icons, Canvas API

#### Backend Infrastructure
- **Runtime:** Node.js v22 (ESM) with native multi-core `cluster`
- **Application Framework:** Express v5
- **Primary Database:** MongoDB Atlas with Mongoose ODM (Pool Size: 200)
- **In-Memory Store:** Redis 7 (Lua scripting, ZSET rankings, Pub/Sub adapter)
- **Validation & Security:** Zod schemas, Helmet, Argon2id, AES-256-GCM

<br />

---

<br />

## 📡 API Reference

### Core Authentication & Communication

| Method | Route | Description |
|:--|:--|:--|
| `GET` | `/api/auth/constellation/challenge` | Generate a single-use auth nonce |
| `POST` | `/api/auth/constellation/login` | Authenticate with star pattern |
| `POST` | `/api/auth/constellation/signup` | Register new biometric constellation identity |
| `POST` | `/api/message/send/:receiverId` | Dispatch an end-to-end encrypted direct message |
| `GET` | `/api/nexus/:id/messages` | Paginated encrypted group message history |
| `DELETE` | `/api/devices/:deviceId` | Revoke a specific hardware session globally |
| `GET` | `/health` | Live cluster health telemetry (Mongo, Redis, Sockets) |

<br />

---

<br />

## 🛠️ Verification & Testing Playbook

*(See [`docs/benchmark-results.md`](docs/benchmark-results.md) and [`docs/CLAIMS.md`](docs/CLAIMS.md).)*

<br />

### 1. Argon2id CPU Multi-Core Saturation
Fires 100 concurrent logins/sec across 300 VUs to stress CPU-intensive Argon2id hashing:
```powershell
# From backend directory:
k6 run tests/k6-auth-crypto.js
```

<br />

### 2. V8 Heap & Memory Footprint Verification
Monitors active V8 heap and RSS per clustered worker:
```powershell
# From backend directory:
node scripts/measure-heap.js
```

<br />

### 3. Golden-Path DM Smoke Check
Verifies signup -> login -> v3 DM send -> Socket.IO + HTTP receive against local MongoDB/Redis:
```powershell
# From backend directory:
node scripts/smoke-dm.js
```

<br />

---

<br />

## 🚀 Getting Started Locally

### Prerequisites
- Node.js **18+** (v22 recommended)
- MongoDB Atlas or local MongoDB instance
- Redis Server (local or cloud instance)
- Cloudinary account (for media storage)

<br />

### Quickstart

```bash
# 1. Clone repository
git clone https://github.com/AagoshRajSri/Orbit.git
cd Orbit

# 2. Configure Backend
cd backend
npm install
cp .env.example .env       # Provide your MongoDB, JWT, and Redis credentials

# 3. Start Multi-Core Clustered Backend
npm run cluster            # Spawns cluster across all CPU cores on :5001

# 4. Start the Vite Single-Page Client
cd ../frontend
npm install
npm run dev                # Starts Vite dev server on :5173
```

- Vite SPA Client: [http://localhost:5173](http://localhost:5173)

<br />

---

<br />

<div align="center">

## 📄 License

MIT License · © 2025-2026 Aagosh Raj Srivastava

<br />

```
Built with mathematical rigor · Secured by design · Engineered to scale
✦  O R B I T  ✦
```

*Every connection matters. Protect it accordingly.*

</div>
