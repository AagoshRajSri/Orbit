import {
  applyEpkUpdate,
  bytesToHex,
  computeIdentityTupleHash,
  concatBytes,
  sha256Hash,
  createPendingNonInitBuffer,
  createQuarantineStore,
  createSeenInitCache,
  createSignedEpkUpdate,
  decodeInnerPayload,
  decodePQXDHHeader,
  decodeSealedEnvelope,
  deriveLongTermIdentity,
  ed25519Sign,
  ed25519FromSeed,
  encodeEpkUpdatePayload,
  encodeDeliveryReceiptPayload,
  encodePQXDHHeader,
  encodeSealedEnvelope,
  encodeTextPayload,
  encodeInlineFilePayload,
  encodeFilePartPayload,
  type FilePart,
  type InlineFile,
  generatePrekeyBundle,
  generateRecoveryPhrase,
  MAX_INIT_INNER_BUCKET,
  MAX_OUTBOX_RETRY_WINDOW_MS,
  mnemonicToMasterSeed,
  OrbitCryptoError,
  type PendingNonInitBuffer,
  prepareOutbound,
  PROTOCOL_VERSION,
  pruneGlarePair,
  type QuarantineStore,
  randomBytes,
  receiveEnvelope,
  rotatePrekeyBundle,
  shouldSendDeliveryReceipt,
  unpadPlaintext,
  UTF8_DECODER,
  UTF8_ENCODER,
  verifyPrekeyBundle,
  zeroizeRatchetState,
  type LongTermIdentity,
  type PartitionedReplayCache,
  type PublicIdentityTuple,
  type PublicPrekeyBundle,
  type BundleSecrets,
  type SignedEpkUpdate,
} from "@orbit/core";
import {
  buildOwnerAuthTranscript,
  canonicalizeRelayOrigin,
  decodeRelayFrame,
  encodeRelayFrame,
  RELAY_AUTH_MODE,
  RELAY_OPCODE,
  type RelayFrame,
} from "@orbit/relay-protocol";
import { assertBundleMatchesInvite, decodeOrbitInvite, encodeOrbitInvite } from "./invites.js";
import {
  BoundedEnvelopeDedupeStore,
  InMemoryTier1Store,
  OutboxStore,
  type ClientContact,
  type ClientSessionRecord,
  type Tier1SecretStore,
  type OutboxEntry,
} from "./storage.js";

export interface DirectoryClient {
  registerInbox?(bundle: PublicPrekeyBundle, secrets: BundleSecrets): Promise<void>;
  publishBundle(bundle: PublicPrekeyBundle): Promise<void>;
  fetchBundle(inboxId: Uint8Array, deliveryToken?: Uint8Array): Promise<PublicPrekeyBundle>;
  fetchEpk(inboxId: Uint8Array, deliveryToken?: Uint8Array): Promise<SignedEpkUpdate | null>;
}

export class InMemoryDirectory implements DirectoryClient {
  private readonly bundles = new Map<string, PublicPrekeyBundle>();
  private readonly epks = new Map<string, SignedEpkUpdate>();

  public publishBundle(bundle: PublicPrekeyBundle): Promise<void> {
    const key = bytesToHex(bundle.inboxId);
    this.bundles.set(key, bundle);
    return Promise.resolve();
  }

  public fetchBundle(inboxId: Uint8Array): Promise<PublicPrekeyBundle> {
    const b = this.bundles.get(bytesToHex(inboxId));
    if (!b) return Promise.reject(new OrbitCryptoError("INVALID_PAYLOAD", "Bundle not found in directory"));
    return Promise.resolve(b);
  }

  public publishEpk(epk: SignedEpkUpdate): void {
    this.epks.set(bytesToHex(epk.inboxId), epk);
  }

  public fetchEpk(inboxId: Uint8Array): Promise<SignedEpkUpdate | null> {
    return Promise.resolve(this.epks.get(bytesToHex(inboxId)) ?? null);
  }
}

export interface ReceivedTextMessage {
  readonly fromContactId: string;
  readonly identityHash: string;
  readonly text: string;
  readonly sessionId: string;
}

export interface OutgoingTextStatus {
  readonly file?: InlineFile;
  readonly envelopeId: string;
  readonly contactId: string;
  readonly identityHash: string;
  readonly text: string;
  readonly state: "queued" | "accepted" | "expired";
}

export interface OrbitClientOptions {
  readonly onOwnerClose?: (code: number) => void;
  readonly onOutboxReady?: () => void;
  readonly onOutgoingText?: (message: OutgoingTextStatus) => void;
  /** Keep queued text in delivery metadata across restarts. Defaults to true. */
  readonly retainOutboxText?: boolean;
  readonly onDeliveryReceipt?: (envelopeId: string, identityHash: string) => void;
  readonly sendDeliveryReceipts?: () => boolean;
  readonly relayUrl: string;
  readonly relayOrigin: string;
  readonly socketFactory?: (url: string) => RelaySocket;
  readonly directory: DirectoryClient;
  readonly store?: Tier1SecretStore;
  readonly nowFn?: () => number;
  readonly onMessage?: (msg: ReceivedTextMessage) => void;
  readonly onFilePart?: (contactId: string, sessionId: string, part: FilePart) => void;
  readonly onFile?: (contactId: string, file: InlineFile) => void;
  readonly onSessionBreak?: (identityHash: string) => void;
}

export interface RelaySocket {
  send(bytes: Uint8Array): void;
  close(): void;
  onMessage(handler: (bytes: Uint8Array) => void): void;
  onError(handler: (error: Error) => void): void;
  onClose(handler: (code: number) => void): void;
}

function browserSocket(url: string): RelaySocket {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  return {
    send: (bytes) => { socket.send(Uint8Array.from(bytes)); },
    close: () => { socket.close(); },
    onMessage: (handler) => { socket.addEventListener("message", (event: { readonly data: unknown }) => {
      if (event.data instanceof ArrayBuffer) handler(new Uint8Array(event.data));
    }); },
    onError: (handler) => { socket.addEventListener("error", () => { handler(new Error("WebSocket connection failed")); }); },
    onClose: (handler) => { socket.addEventListener("close", (event: { readonly code: number }) => { handler(event.code); }); },
  };
}

function solvePowForChallenge(serverPowNonce: Uint8Array, destInboxId: Uint8Array, bucket: number, difficulty: number): bigint {
  const input = concatBytes(new TextEncoder().encode("Orbit-Relay-PoW-v1"), serverPowNonce, destInboxId, new Uint8Array(16));
  const view = new DataView(input.buffer);
  view.setBigUint64(input.length - 16, BigInt(bucket));
  for (let nonce = 0n; nonce < 10_000_000n; nonce += 1n) {
    view.setBigUint64(input.length - 8, nonce);
    const digest = sha256Hash(input);
    const word = new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getUint32(0);
    if (Math.clz32(word) >= difficulty) return nonce;
  }
  throw new Error("Could not satisfy relay proof of work");
}

export function deriveRelayAuthKey(receiveSecret: Uint8Array): ReturnType<typeof ed25519FromSeed> {
  const label = new TextEncoder().encode("Orbit-Relay-AuthKey-v1");
  const material = concatBytes(Uint8Array.of(0, label.length), label, receiveSecret);
  const seed = sha256Hash(material);
  material.fill(0);
  try {
    return ed25519FromSeed(seed);
  } finally {
    seed.fill(0);
  }
}

export function relayAuthPublicKeyHash(receiveSecret: Uint8Array): Uint8Array {
  const authKey = deriveRelayAuthKey(receiveSecret);
  authKey.priv.fill(0);
  return sha256Hash(authKey.pub);
}

export class OrbitClient {
  public readonly store: Tier1SecretStore;
  public readonly dedupe = new BoundedEnvelopeDedupeStore();
  public readonly outbox = new OutboxStore();
  private readonly relayUrl: string;
  private readonly socketFactory: (url: string) => RelaySocket;
  private readonly relayOrigin: string;
  private readonly directory: DirectoryClient;
  private readonly nowFn: () => number;
  private readonly onOwnerClose: OrbitClientOptions["onOwnerClose"];
  private readonly onOutboxReady: OrbitClientOptions["onOutboxReady"];
  private readonly onOutgoingText: OrbitClientOptions["onOutgoingText"];
  private readonly onFilePart: OrbitClientOptions["onFilePart"];
  private readonly onFile: OrbitClientOptions["onFile"];
  private readonly retainOutboxText: boolean;
  private readonly onDeliveryReceipt: OrbitClientOptions["onDeliveryReceipt"];
  private readonly sendDeliveryReceipts: OrbitClientOptions["sendDeliveryReceipts"];
  private readonly onMessage: ((msg: ReceivedTextMessage) => void) | undefined;
  private readonly onSessionBreak: ((identityHash: string) => void) | undefined;
  private readonly seenInitCache: PartitionedReplayCache = createSeenInitCache();
  private readonly pendingNonInit: PendingNonInitBuffer = createPendingNonInitBuffer();
  private readonly quarantine: QuarantineStore = createQuarantineStore();
  private readonly epkStore = new Map<string, SignedEpkUpdate>();
  private ownerWs: RelaySocket | null = null;
  private sendReqId = 1;
  private stateTail: Promise<void> = Promise.resolve();
  private outboxRestored = false;
  private outboxFlush: Promise<void> | undefined;
  private publicBundle: PublicPrekeyBundle | null = null;
  private epkSeq = 0;

  public constructor(options: OrbitClientOptions) {
    this.socketFactory = options.socketFactory ?? browserSocket;
    this.relayUrl = options.relayUrl.replace(/\/$/, "");
    this.relayOrigin = canonicalizeRelayOrigin(options.relayOrigin);
    this.directory = options.directory;
    this.store = options.store ?? new InMemoryTier1Store();
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onMessage = options.onMessage;
    this.onOwnerClose = options.onOwnerClose;
    this.onOutboxReady = options.onOutboxReady;
    this.onOutgoingText = options.onOutgoingText;
    this.onFilePart = options.onFilePart;
    this.onFile = options.onFile;
    this.retainOutboxText = options.retainOutboxText ?? true;
    this.onDeliveryReceipt = options.onDeliveryReceipt;
    this.sendDeliveryReceipts = options.sendDeliveryReceipts;
    this.onSessionBreak = options.onSessionBreak;
  }

  public async initNewAccount(label?: string): Promise<{
    readonly phrase: string;
    readonly identity: LongTermIdentity;
    readonly bundle: PublicPrekeyBundle;
    readonly label?: string | undefined;
  }> {
    const phrase = generateRecoveryPhrase();
    const seed = mnemonicToMasterSeed(phrase);
    const identity = deriveLongTermIdentity(seed, { deviceId: 1 });
    const nowMs = this.nowFn();
    const gen = generatePrekeyBundle(identity, { nowMs });
    this.epkSeq = Math.max(this.epkSeq + 1, Math.floor(nowMs));
    await this.store.setIdentity(identity);
    await this.store.setBundleSecrets(gen.secrets);
    this.publicBundle = gen.publicBundle;
    await this.directory.registerInbox?.(gen.publicBundle, gen.secrets);
    await this.directory.publishBundle(gen.publicBundle);
    return { phrase, identity, bundle: gen.publicBundle, label };
  }

  public async rotateKeys(): Promise<{ readonly bundle: PublicPrekeyBundle; readonly epkUpdate: SignedEpkUpdate }> {
    const identity = await this.store.getIdentity();
    const secrets = await this.store.getBundleSecrets();
    if (!identity || !secrets) throw new OrbitCryptoError("INVALID_STATE", "Identity not initialized");
    const nowMs = this.nowFn();
    const rotated = rotatePrekeyBundle(identity, secrets, { nowMs });
    await this.store.setBundleSecrets(rotated.secrets);
    this.publicBundle = rotated.publicBundle;
    await this.directory.publishBundle(rotated.publicBundle);
    this.epkSeq = Math.max(this.epkSeq + 1, Math.floor(nowMs));
    const epkUpdate = createSignedEpkUpdate(identity, rotated.secrets, this.epkSeq, nowMs);
    return { bundle: rotated.publicBundle, epkUpdate };
  }

  public async createInvite(deliveryToken: Uint8Array, label?: string): Promise<string> {
    const identity = await this.store.getIdentity();
    if (!identity) throw new OrbitCryptoError("INVALID_STATE", "Identity not initialized");
    return encodeOrbitInvite({
      version: 1,
      inboxId: identity.inboxId,
      identity: { ikSigPub: identity.ikSigPub, ikDhPub: identity.ikDhPub, deviceId: identity.deviceId },
      deliveryToken,
      label,
    });
  }

  public async acceptInvite(contactId: string, inviteUri: string): Promise<ClientContact> {
    const invite = decodeOrbitInvite(inviteUri);
    const bundle = await this.directory.fetchBundle(invite.inboxId, invite.deliveryToken);
    assertBundleMatchesInvite(bundle, invite);
    verifyPrekeyBundle(bundle, this.nowFn());
    const contact: ClientContact = {
      contactId,
      inboxId: invite.inboxId,
      identity: invite.identity,
      deliveryToken: invite.deliveryToken,
      minBundleSeq: bundle.bundleSeq,
      latestBundle: bundle,
    };
    await this.store.upsertContact(contact);
    return contact;
  }

  private updateState(work: () => Promise<void>): Promise<void> {
    const pending = this.stateTail.then(work);
    this.stateTail = pending.catch(() => undefined);
    return pending;
  }

  public sendText(contactId: string, text: string): Promise<void> {
    return this.updateState(async () => {
      await this.prepareMessage(contactId, text, false);
      await this.flushOutbox();
    });
  }

  public queueText(contactId: string, text: string): Promise<void> {
    return this.updateState(() => this.prepareMessage(contactId, text, true));
  }

  public queueFile(contactId: string, file: InlineFile): Promise<void> {
    return this.updateState(() => this.prepareMessage(contactId, file, true));
  }

  public queueFilePart(contactId: string, part: FilePart, signal: AbortSignal): Promise<void> {
    return this.updateState(() => this.prepareMessage(contactId, part, false, signal));
  }

  private async prepareMessage(contactId: string, message: string | InlineFile | FilePart, track: boolean, signal?: AbortSignal): Promise<void> {
    const identity = await this.store.getIdentity();
    const contact = await this.store.getContact(contactId);
    if (!identity || !contact) throw new OrbitCryptoError("INVALID_STATE", "Missing identity or contact");
    const nowMs = this.nowFn();
    const identityHash = computeIdentityTupleHash(contact.identity);
    let sess = await this.store.getSession(identityHash);

    const bundle = contact.latestBundle ?? (await this.directory.fetchBundle(contact.inboxId, contact.deliveryToken));
    if (!contact.latestBundle) {
      // Recovery restores the identity pin. Cache the first verified bundle for offline sends.
      assertBundleMatchesInvite(bundle, { version: 1, inboxId: contact.inboxId, identity: contact.identity });
      verifyPrekeyBundle(bundle, nowMs, { minBundleSeq: contact.minBundleSeq });
      await this.store.upsertContact({ ...contact, latestBundle: bundle, minBundleSeq: bundle.bundleSeq });
    }
    const text = typeof message === "string" ? message : "";
    const rawPayload = typeof message === "string" ? encodeTextPayload(message, nowMs)
      : "transferId" in message ? encodeFilePartPayload(message, nowMs) : encodeInlineFilePayload(message, nowMs);

    const enqueuePrepared = async (
      plaintext: Uint8Array,
      awaitingFirstReply: boolean,
      handshakeStartedAtMs: number | undefined,
      curSess: ClientSessionRecord | null
    ): Promise<ClientSessionRecord> => {
      const pqHeader = curSess?.lastPqxdhHeaderBytes ? decodePQXDHHeader(curSess.lastPqxdhHeaderBytes) : undefined;
      const out = prepareOutbound({
        senderIdentity: identity,
        recipientBundle: bundle,
        expectedIdentity: contact.identity,
        expectedInboxId: contact.inboxId,
        latestEpkUpdate: contact.latestEpkUpdate,
        sessionState: curSess?.state,
        pqxdhHeader: pqHeader,
        ...(awaitingFirstReply
          ? { awaitingFirstReply: true as const, handshakeStartedAtMs: handshakeStartedAtMs ?? nowMs }
          : { awaitingFirstReply: false as const }),
        initCountSent: curSess?.initCountSent ?? 0,
        // Once the hello is queued, larger frames travel as non-init while we await a reply.
        ...(curSess && plaintext.length > MAX_INIT_INNER_BUCKET - 2 ? { maxInitMessages: 0 } : {}),
        plaintext,
        nowMs,
      });

      const nextSess: ClientSessionRecord = {
        sessionId: curSess?.sessionId ?? bytesToHex(randomBytes(8)),
        identityHash,
        state: out.nextState,
        glarePair: curSess?.glarePair && { ...curSess.glarePair, canonicalState: out.nextState },
        latestPeerSentAtMs: curSess?.latestPeerSentAtMs,
        awaitingFirstReply,
        handshakeStartedAtMs: awaitingFirstReply ? (handshakeStartedAtMs ?? nowMs) : undefined,
        initCountSent: awaitingFirstReply ? (curSess?.initCountSent ?? 0) + Number(Boolean(out.pqxdhHeader)) : 0,
        lastPqxdhHeaderBytes: out.pqxdhHeader ? encodePQXDHHeader(out.pqxdhHeader) : curSess?.lastPqxdhHeaderBytes,
      };

      const authMode = contact.deliveryToken ? RELAY_AUTH_MODE.DELIVERY_TOKEN : RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW;
      const token = contact.deliveryToken ?? contact.requestToken ?? new Uint8Array(32);
      const entry: OutboxEntry = {
        envelopeIdHex: bytesToHex(out.envelopeId),
        destInboxId: contact.inboxId,
        authMode,
        token,
        wireBytes: out.wireBytes,
        createdAtMs: nowMs,
        nextRetryAtMs: nowMs,
        attempts: 0,
        ...(track && plaintext === rawPayload ? { textDelivery: {
          contactId, text: this.retainOutboxText ? text : "", identityHash,
        } } : {}),
      };
      signal?.throwIfAborted();
      await this.store.commitOutbound(nextSess, entry);
      this.outbox.enqueue(entry);
      this.reportOutgoing(entry, "queued", message);
      this.onOutboxReady?.();
      return nextSess;
    };

    if (!sess && rawPayload.length > MAX_INIT_INNER_BUCKET - 2) {
      // Auto-split oversized first message into <=512 B hello + non-init content
      sess = await enqueuePrepared(encodeTextPayload("", nowMs), true, nowMs, null);
      await enqueuePrepared(rawPayload, true, nowMs, sess);
    } else {
      const awaiting = sess ? sess.awaitingFirstReply : true;
      await enqueuePrepared(rawPayload, awaiting, sess?.handshakeStartedAtMs ?? nowMs, sess);
    }

  }

  private reportOutgoing(entry: OutboxEntry, state: OutgoingTextStatus["state"], initial?: string | InlineFile): void {
    if (entry.textDelivery) this.onOutgoingText?.({
      ...entry.textDelivery, text: typeof initial === "string" ? initial : (this.retainOutboxText ? entry.textDelivery.text : ""),
      ...(initial && typeof initial !== "string" ? { file: initial } : {}),
      envelopeId: entry.envelopeIdHex, state,
    });
  }

  public sendEpkUpdateTo(contactId: string, epkUpdate: SignedEpkUpdate): Promise<void> {
    return this.updateState(() => this.prepareEpkUpdate(contactId, epkUpdate));
  }

  private async prepareEpkUpdate(contactId: string, epkUpdate: SignedEpkUpdate): Promise<void> {
    const identity = await this.store.getIdentity();
    const contact = await this.store.getContact(contactId);
    if (!identity || !contact) return;
    const identityHash = computeIdentityTupleHash(contact.identity);
    const sess = await this.store.getSession(identityHash);
    if (!sess) return;
    const bundle = contact.latestBundle ?? (await this.directory.fetchBundle(contact.inboxId, contact.deliveryToken));
    const nowMs = this.nowFn();
    await this.queueControl(identity, contact, sess, encodeEpkUpdatePayload(epkUpdate, nowMs), bundle, nowMs);
    await this.flushOutbox();
  }

  private async queueControl(
    identity: LongTermIdentity, contact: ClientContact, sess: ClientSessionRecord,
    plaintext: Uint8Array, bundle: PublicPrekeyBundle, nowMs: number
  ): Promise<void> {
    const out = prepareOutbound({
      senderIdentity: identity,
      recipientBundle: bundle,
      expectedIdentity: contact.identity,
      expectedInboxId: contact.inboxId,
      latestEpkUpdate: contact.latestEpkUpdate,
      sessionState: sess.state,
      awaitingFirstReply: false,
      plaintext,
      nowMs,
    });
    const authMode = contact.deliveryToken ? RELAY_AUTH_MODE.DELIVERY_TOKEN : RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW;
    const token = contact.deliveryToken ?? contact.requestToken ?? new Uint8Array(32);
    const entry: OutboxEntry = {
      envelopeIdHex: bytesToHex(out.envelopeId),
      destInboxId: contact.inboxId,
      authMode,
      token,
      wireBytes: out.wireBytes,
      createdAtMs: nowMs,
      nextRetryAtMs: nowMs,
      attempts: 0,
    };
    await this.store.commitOutbound({
      ...sess, state: out.nextState,
      glarePair: sess.glarePair && { ...sess.glarePair, canonicalState: out.nextState },
    }, entry);
    this.outbox.enqueue(entry);
    this.onOutboxReady?.();
  }

  public async forceRehandshake(contactId: string): Promise<void> {
    const contact = await this.store.getContact(contactId);
    if (!contact) return;
    const freshBundle = await this.directory.fetchBundle(contact.inboxId, contact.deliveryToken);
    verifyPrekeyBundle(freshBundle, this.nowFn(), { minBundleSeq: contact.minBundleSeq });
    await this.store.upsertContact({ ...contact, latestBundle: freshBundle, minBundleSeq: freshBundle.bundleSeq });
    const identityHash = computeIdentityTupleHash(contact.identity);
    const cur = await this.store.getSession(identityHash);
    if (cur) {
      await this.store.deleteSession(identityHash);
      zeroizeRatchetState(cur.state);
    }
  }

  public async flushOutbox(): Promise<void> {
    this.outboxFlush ??= this.flushDueOutbox().finally(() => {
      this.outboxFlush = undefined;
    });
    await this.outboxFlush;
  }

  private async flushDueOutbox(): Promise<void> {
    if (!this.outboxRestored) {
      const now = this.nowFn();
      for (const entry of await this.store.listOutbox()) {
        if (now - entry.createdAtMs > MAX_OUTBOX_RETRY_WINDOW_MS) {
          await this.store.removeOutbox(entry.envelopeIdHex);
          this.reportOutgoing(entry, "expired");
        } else {
          this.outbox.enqueue(entry);
          this.reportOutgoing(entry, "queued");
        }
      }
      this.outboxRestored = true;
    }
    const now = this.nowFn();
    for (const entry of this.outbox.expiredItems(now)) {
      await this.store.removeOutbox(entry.envelopeIdHex);
      this.outbox.markAcked(entry.envelopeIdHex);
      this.reportOutgoing(entry, "expired");
    }
    const due = this.outbox.dueItems(now);
    if (due.length === 0) return;

    await new Promise<void>((resolve, reject) => {
      const ws = this.socketFactory(`${this.relayUrl}/v1/ws/send`);
      let challengeNonce: Uint8Array | null = null;
      let difficulty = 12;
      let idx = 0;
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.close();
        if (error) {
          for (const item of due.slice(idx)) this.outbox.markRetry(item.envelopeIdHex, this.nowFn());
          reject(error);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => { finish(new Error("Relay send timed out")); }, 15_000);

      const sendNext = () => {
        const item = due.at(idx);
        if (!item || !challengeNonce) {
          finish();
          return;
        }
        const nowMs = this.nowFn();
        const bucket = Math.floor(nowMs / 60_000);
        const powNonce =
          item.authMode === RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW
            ? solvePowForChallenge(challengeNonce, item.destInboxId, bucket, difficulty)
            : undefined;
        const env = decodeSealedEnvelope(item.wireBytes);
        this.sendReqId += 1;
        ws.send(
          encodeRelayFrame({
            opcode: RELAY_OPCODE.SEND,
            requestId: this.sendReqId,
            envelopeId: env.envelopeId,
            destInboxId: item.destInboxId,
            cryptoVersion: PROTOCOL_VERSION,
            authMode: item.authMode,
            token: item.token,
            powEpochBucket: bucket,
            powNonce,
            sealedPayload: item.wireBytes,
          })
        );
      };

      ws.onMessage((data) => {
        if (settled) return;
        try {
          const frame = decodeRelayFrame(new Uint8Array(data));
          if (frame.opcode === RELAY_OPCODE.SEND_CHALLENGE) {
            challengeNonce = frame.serverPowNonce;
            difficulty = frame.defaultPowDifficulty;
            sendNext();
          } else if (frame.opcode === RELAY_OPCODE.RELAY_ACCEPT_ACK) {
            const item = due.at(idx);
            if (!item || frame.requestId !== this.sendReqId || bytesToHex(frame.envelopeId) !== item.envelopeIdHex) return;
            void this.store.removeOutbox(item.envelopeIdHex).then(() => {
              this.outbox.markAcked(item.envelopeIdHex);
              this.reportOutgoing(item, "accepted");
              if (settled) return;
              idx += 1;
              sendNext();
            }).catch(() => { finish(new Error("Could not commit relay acknowledgement")); });
          } else if (frame.opcode === RELAY_OPCODE.ERROR) {
            const item = due.at(idx);
            if (!item || frame.requestId !== this.sendReqId) return;
            this.outbox.markRetry(item.envelopeIdHex, this.nowFn());
            idx += 1;
            sendNext();
          }
        } catch (error) {
          finish(error instanceof Error ? error : new Error("Invalid relay response"));
        }
      });
      ws.onError(finish);
      ws.onClose(() => { finish(new Error("Relay closed before acknowledging the outbox")); });
    });
  }

  public async connectOwner(): Promise<void> {
    const identity = await this.store.getIdentity();
    if (!identity) throw new OrbitCryptoError("INVALID_STATE", "Identity not initialized");

    await new Promise<void>((resolve, reject) => {
      const ws = this.socketFactory(`${this.relayUrl}/v1/ws/owner`);
      this.ownerWs = ws;
      let resolved = false;
      const deadline = setTimeout(() => {
        reject(new Error("Relay owner authentication timed out"));
        ws.close();
      }, 10_000);

      ws.onMessage((data) => {
        void (async () => {
          if (this.ownerWs !== ws) return;
          const frame = decodeRelayFrame(new Uint8Array(data));
          if (frame.opcode === RELAY_OPCODE.AUTH_CHALLENGE) {
            if (frame.relayOrigin !== this.relayOrigin) throw new Error("Unexpected relay origin");
            const ts = this.nowFn();
            const transcript = buildOwnerAuthTranscript({
              dialedOrigin: this.relayOrigin,
              nonce: frame.nonce,
              serverTsMs: frame.serverTsMs,
              hasTlsExporter: false,
              tlsExporter: new Uint8Array(32),
              inboxId: identity.inboxId,
              deviceId: identity.deviceId,
              clientTsMs: ts,
            });
            const authKey = deriveRelayAuthKey(identity.receiveSecret);
            const sig = ed25519Sign(transcript, authKey.priv);
            authKey.priv.fill(0);
            ws.send(
              encodeRelayFrame({
                opcode: RELAY_OPCODE.AUTH_RESPONSE,
                requestId: 1,
                inboxId: identity.inboxId,
                deviceId: identity.deviceId,
                clientTsMs: ts,
                hasTlsExporter: false,
                tlsExporter: new Uint8Array(32),
                authPub: authKey.pub,
                authSig: sig,
              })
            );
          } else if (frame.opcode === RELAY_OPCODE.ERROR && !resolved) {
            throw new Error("Relay rejected owner authentication");
          } else if (frame.opcode === RELAY_OPCODE.AUTH_OK) {
            if (!resolved) {
              resolved = true;
              clearTimeout(deadline);
              resolve();
            }
          } else if (frame.opcode === RELAY_OPCODE.PING) {
            ws.send(encodeRelayFrame({ opcode: RELAY_OPCODE.PONG, requestId: frame.requestId, tsMs: frame.tsMs }));
          } else if (frame.opcode === RELAY_OPCODE.DELIVER && resolved) {
            await this.updateState(async () => {
              if (this.ownerWs === ws) await this.handleDeliverFrame(ws, frame);
            });
          }
        })().catch((error: unknown) => {
          if (!resolved) reject(error instanceof Error ? error : new Error("Owner protocol error"));
          ws.close();
        });
      });
      ws.onError((err) => {
        if (!resolved) reject(err);
      });
      ws.onClose((code) => {
        clearTimeout(deadline);
        if (this.ownerWs === ws) {
          this.ownerWs = null;
          this.onOwnerClose?.(code);
        }
        if (!resolved) reject(new Error("Relay closed before owner authentication"));
      });
    });
  }

  public disconnectOwner(): void {
    const previous = this.ownerWs;
    this.ownerWs = null;
    previous?.close();
  }

  private async handleDeliverFrame(
    ws: RelaySocket,
    frame: Extract<RelayFrame, { readonly opcode: typeof RELAY_OPCODE.DELIVER }>
  ): Promise<void> {
    const identity = await this.store.getIdentity();
    const secrets = await this.store.getBundleSecrets();
    if (!identity || !secrets) return;

    const envelope = decodeSealedEnvelope(frame.sealedPayload);
    const envIdHex = bytesToHex(envelope.envelopeId);
    const nowMs = this.nowFn();
    if (this.dedupe.has(envIdHex, nowMs)) {
      ws.send(encodeRelayFrame({ opcode: RELAY_OPCODE.DELIVER_ACK, requestId: 0, deliveryId: frame.deliveryId }));
      return;
    }

    const contacts = await this.store.listContacts();
    const sessions = await this.store.listSessions();
    const existingSessions = new Map(
      sessions.map((s) => {
        const contact = contacts.find((c) => computeIdentityTupleHash(c.identity) === s.identityHash);
        const ident: PublicIdentityTuple = contact?.identity ?? { ikSigPub: new Uint8Array(32), ikDhPub: new Uint8Array(32), deviceId: 1 };
        return [s.identityHash, { sessionId: s.sessionId, identity: ident, state: s.state, awaitingFirstReply: s.awaitingFirstReply, glarePair: s.glarePair, latestPeerSentAtMs: s.latestPeerSentAtMs }] as const;
      })
    );

    const dedupeSet = this.dedupe.toSet(nowMs);
    const res = (() => {
      try {
        return receiveEnvelope({
          recipientIdentity: identity,
          bundleSecrets: secrets,
          envelope,
          contacts,
          seenInitCache: this.seenInitCache,
          sessionId: bytesToHex(randomBytes(8)),
          existingSessions,
          seenEnvelopeIds: dedupeSet,
          pendingNonInitBuffer: this.pendingNonInit,
          quarantineStore: this.quarantine,
          nowMs,
        });
      } catch (error) {
        if (error instanceof OrbitCryptoError && error.code === "ROTATION_WINDOW_EXPIRED") return null;
        throw error;
      }
    })();
    if (!res) {
      // The relay may still hold envelopes addressed to prekeys lost during recovery.
      ws.send(encodeRelayFrame({ opcode: RELAY_OPCODE.DELIVER_ACK, requestId: 0, deliveryId: frame.deliveryId }));
      return;
    }

    if (res.kind === "message") {
      const previous = sessions.find((session) => session.identityHash === res.identityHash);
      const pruned = res.glarePair && pruneGlarePair(res.glarePair, nowMs);
      const awaitingFirstReply = res.glareResolution === "keep_outbound" && previous?.awaitingFirstReply === true;
      const session: ClientSessionRecord = {
        sessionId: res.sessionId,
        identityHash: res.identityHash,
        state: pruned ? pruned.pair.canonicalState : res.state,
        glarePair: pruned?.pair,
        latestPeerSentAtMs: res.latestPeerSentAtMs,
        awaitingFirstReply,
        initCountSent: awaitingFirstReply ? previous.initCountSent : 0,
        handshakeStartedAtMs: awaitingFirstReply ? previous.handshakeStartedAtMs : undefined,
        lastPqxdhHeaderBytes: awaitingFirstReply ? previous.lastPqxdhHeaderBytes : undefined,
      };
      if (this.store.commitInbound && !res.continuedExistingSession) await this.store.commitInbound(session, secrets);
      else await this.store.saveSession(session);
      this.dedupe.add(envIdHex, nowMs);
      for (const state of pruned?.retiredStates ?? []) zeroizeRatchetState(state);

      const inner = decodeInnerPayload(unpadPlaintext(res.plaintext));
      let matchedContact = contacts.find((c) => computeIdentityTupleHash(c.identity) === res.identityHash);
      if (matchedContact?.deliveryToken && previous && !res.continuedExistingSession &&
          res.glareResolution !== "keep_outbound") {
        const update = await this.directory.fetchEpk(matchedContact.inboxId, matchedContact.deliveryToken).catch(() => null);
        if (update && update.recordSeq > Math.max(matchedContact.latestEpkUpdate?.recordSeq ?? 0,
          matchedContact.latestBundle?.bundleSeq ?? 0)) {
          applyEpkUpdate(this.epkStore, update, matchedContact.identity.ikSigPub, nowMs, {
            contactId: matchedContact.contactId, expectedInboxId: matchedContact.inboxId,
            deviceId: matchedContact.identity.deviceId,
          });
          matchedContact = { ...matchedContact, latestEpkUpdate: update };
          await this.store.upsertContact(matchedContact);
        }
      }
      if (inner.type === "TEXT" && inner.text.length > 0 && matchedContact) {
        this.onMessage?.({
          fromContactId: matchedContact.contactId,
          identityHash: res.identityHash,
          text: inner.text,
          sessionId: res.sessionId,
        });
      } else if (inner.type === "FILE_PART" && matchedContact) {
        this.onFilePart?.(matchedContact.contactId, res.sessionId, inner.part);
      } else if (inner.type === "INLINE_FILE" && matchedContact) {
        this.onFile?.(matchedContact.contactId, inner.file);
      } else if (inner.type === "EPK_UPDATE" && matchedContact) {
        applyEpkUpdate(this.epkStore, inner.record, matchedContact.identity.ikSigPub, nowMs, {
          contactId: matchedContact.contactId,
          expectedInboxId: matchedContact.inboxId,
          deviceId: matchedContact.identity.deviceId,
        });
        await this.store.upsertContact({ ...matchedContact, latestEpkUpdate: inner.record });
      }
      if (matchedContact && inner.type === "DELIVERY_RECEIPT") {
        this.onDeliveryReceipt?.(bytesToHex(inner.targetEnvelopeId), res.identityHash);
      } else if (matchedContact?.latestBundle && matchedContact.deliveryToken && !session.awaitingFirstReply &&
          (inner.type === "TEXT" && inner.text.length > 0 || inner.type === "INLINE_FILE" && this.onFile) &&
          shouldSendDeliveryReceipt(inner) && this.sendDeliveryReceipts?.()) {
        // Receipt delivery is optional and must not prevent receipt of the text itself.
        await this.queueControl(identity, matchedContact, session,
          encodeDeliveryReceiptPayload(envelope.envelopeId, nowMs), matchedContact.latestBundle, nowMs).catch(() => undefined);
      }

      // Drain any buffered non-init packets for this identity in FIFO order
      const buffered = this.pendingNonInit.drain(res.identityHash, nowMs);
      for (const pendingEnv of buffered) {
        await this.handleDeliverFrame(ws, {
          opcode: RELAY_OPCODE.DELIVER,
          requestId: 0,
          deliveryId: frame.deliveryId,
          relayTsBucket: frame.relayTsBucket,
          cryptoVersion: PROTOCOL_VERSION,
          sealedPayload: encodeSealedEnvelope(pendingEnv),
        });
      }
    } else if (res.kind === "session_break") {
      await this.store.saveSession({
        sessionId: res.sessionId,
        identityHash: res.identityHash,
        state: res.state,
        awaitingFirstReply: false,
        initCountSent: 0,
      });
      this.onSessionBreak?.(res.identityHash);
    }

    ws.send(encodeRelayFrame({ opcode: RELAY_OPCODE.DELIVER_ACK, requestId: 0, deliveryId: frame.deliveryId }));
  }

  public getCurrentPublicBundle(): PublicPrekeyBundle | null {
    return this.publicBundle;
  }

  public static decodeText(bytes: Uint8Array): string {
    return UTF8_DECODER.decode(bytes);
  }

  public static encodeText(s: string): Uint8Array {
    return UTF8_ENCODER.encode(s);
  }
}
