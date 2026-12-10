import { createHash } from "node:crypto";
import { WebSocket } from "ws";
import {
  applyEpkUpdate,
  bytesToHex,
  computeIdentityTupleHash,
  createPendingNonInitBuffer,
  createQuarantineStore,
  createSeenInitCache,
  createSignedEpkUpdate,
  decodeInnerPayload,
  decodePQXDHHeader,
  decodeSealedEnvelope,
  deriveLongTermIdentity,
  ed25519Sign,
  encodeEpkUpdatePayload,
  encodePQXDHHeader,
  encodeSealedEnvelope,
  encodeTextPayload,
  generatePrekeyBundle,
  generateRecoveryPhrase,
  MAX_INIT_INNER_BUCKET,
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
  type SignedEpkUpdate,
} from "@orbit/core";
import {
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
} from "./storage.js";

export interface DirectoryClient {
  publishBundle(bundle: PublicPrekeyBundle): Promise<void>;
  fetchBundle(inboxId: Uint8Array): Promise<PublicPrekeyBundle>;
  fetchEpk(inboxId: Uint8Array): Promise<SignedEpkUpdate | null>;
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

export interface OrbitClientOptions {
  readonly relayUrl: string;
  readonly relayOrigin: string;
  readonly directory: DirectoryClient;
  readonly store?: Tier1SecretStore;
  readonly nowFn?: () => number;
  readonly onMessage?: (msg: ReceivedTextMessage) => void;
  readonly onSessionBreak?: (identityHash: string) => void;
}

function buildOwnerAuthTranscript(options: {
  readonly dialedOrigin: string;
  readonly nonce: Uint8Array;
  readonly inboxId: Uint8Array;
  readonly deviceId: number;
  readonly clientTsMs: number;
}): Uint8Array {
  const originBytes = Buffer.from(options.dialedOrigin, "utf8");
  const header = Buffer.from("Orbit-Relay-Auth-v1", "utf8");
  const buf = Buffer.allocUnsafe(2 + header.length + 2 + originBytes.length + options.nonce.length + options.inboxId.length + 4 + 8 + 1);
  let off = 0;
  buf.writeUInt16BE(header.length, off);
  off += 2;
  header.copy(buf, off);
  off += header.length;
  buf.writeUInt16BE(originBytes.length, off);
  off += 2;
  originBytes.copy(buf, off);
  off += originBytes.length;
  Buffer.from(options.nonce).copy(buf, off);
  off += options.nonce.length;
  Buffer.from(options.inboxId).copy(buf, off);
  off += options.inboxId.length;
  buf.writeUInt32BE(options.deviceId >>> 0, off);
  off += 4;
  buf.writeBigUInt64BE(BigInt(Math.floor(options.clientTsMs)), off);
  off += 8;
  buf.writeUInt8(0, off);
  return new Uint8Array(buf);
}

function solvePowForChallenge(serverPowNonce: Uint8Array, destInboxId: Uint8Array, bucket: number, difficulty: number): bigint {
  const meta = Buffer.allocUnsafe(16);
  meta.writeBigUInt64BE(BigInt(bucket), 0);
  for (let n = 0n; n < 10_000_000n; n += 1n) {
    meta.writeBigUInt64BE(n, 8);
    const h = createHash("sha256");
    h.update("Orbit-Relay-PoW-v1");
    h.update(serverPowNonce);
    h.update(destInboxId);
    h.update(meta);
    const d = h.digest();
    let zeros = 0;
    for (const byte of d) {
      if (byte === 0) zeros += 8;
      else {
        zeros += Math.clz32(byte) - 24;
        break;
      }
    }
    if (zeros >= difficulty) return n;
  }
  throw new Error("PoW solve failed");
}

export class OrbitClient {
  public readonly store: Tier1SecretStore;
  public readonly dedupe = new BoundedEnvelopeDedupeStore();
  public readonly outbox = new OutboxStore();
  private readonly relayUrl: string;
  private readonly relayOrigin: string;
  private readonly directory: DirectoryClient;
  private readonly nowFn: () => number;
  private readonly onMessage: ((msg: ReceivedTextMessage) => void) | undefined;
  private readonly onSessionBreak: ((identityHash: string) => void) | undefined;
  private readonly seenInitCache: PartitionedReplayCache = createSeenInitCache();
  private readonly pendingNonInit: PendingNonInitBuffer = createPendingNonInitBuffer();
  private readonly quarantine: QuarantineStore = createQuarantineStore();
  private readonly epkStore = new Map<string, SignedEpkUpdate>();
  private ownerWs: WebSocket | null = null;
  private sendReqId = 1;
  private publicBundle: PublicPrekeyBundle | null = null;
  private epkSeq = 0;

  public constructor(options: OrbitClientOptions) {
    this.relayUrl = options.relayUrl.replace(/\/$/, "");
    this.relayOrigin = canonicalizeRelayOrigin(options.relayOrigin);
    this.directory = options.directory;
    this.store = options.store ?? new InMemoryTier1Store();
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onMessage = options.onMessage;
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
    const bundle = await this.directory.fetchBundle(invite.inboxId);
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

  public async sendText(contactId: string, text: string): Promise<void> {
    const identity = await this.store.getIdentity();
    const contact = await this.store.getContact(contactId);
    if (!identity || !contact) throw new OrbitCryptoError("INVALID_STATE", "Missing identity or contact");
    const nowMs = this.nowFn();
    const identityHash = computeIdentityTupleHash(contact.identity);
    let sess = await this.store.getSession(identityHash);

    const bundle = contact.latestBundle ?? (await this.directory.fetchBundle(contact.inboxId));
    const rawPayload = encodeTextPayload(text, nowMs);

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
        plaintext,
        nowMs,
      });

      const nextSess: ClientSessionRecord = {
        sessionId: curSess?.sessionId ?? bytesToHex(randomBytes(8)),
        identityHash,
        state: out.nextState,
        awaitingFirstReply,
        handshakeStartedAtMs: awaitingFirstReply ? (handshakeStartedAtMs ?? nowMs) : undefined,
        initCountSent: awaitingFirstReply ? (curSess?.initCountSent ?? 0) + 1 : 0,
        lastPqxdhHeaderBytes: out.pqxdhHeader ? encodePQXDHHeader(out.pqxdhHeader) : curSess?.lastPqxdhHeaderBytes,
      };
      await this.store.saveSession(nextSess);

      const authMode = contact.deliveryToken ? RELAY_AUTH_MODE.DELIVERY_TOKEN : RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW;
      const token = contact.deliveryToken ?? contact.requestToken ?? new Uint8Array(32);
      this.outbox.enqueue({
        envelopeIdHex: bytesToHex(out.envelopeId),
        destInboxId: contact.inboxId,
        authMode,
        token,
        wireBytes: out.wireBytes,
        createdAtMs: nowMs,
        nextRetryAtMs: nowMs,
        attempts: 0,
      });
      return nextSess;
    };

    if (!sess && rawPayload.length > MAX_INIT_INNER_BUCKET - 2) {
      // Auto-split oversized first message into <=512 B hello + non-init content
      sess = await enqueuePrepared(encodeTextPayload("", nowMs), true, nowMs, null);
      await enqueuePrepared(rawPayload, false, undefined, sess);
    } else {
      const awaiting = sess ? sess.awaitingFirstReply : true;
      await enqueuePrepared(rawPayload, awaiting, sess?.handshakeStartedAtMs ?? nowMs, sess);
    }

    await this.flushOutbox();
  }

  public async sendEpkUpdateTo(contactId: string, epkUpdate: SignedEpkUpdate): Promise<void> {
    const identity = await this.store.getIdentity();
    const contact = await this.store.getContact(contactId);
    if (!identity || !contact) return;
    const identityHash = computeIdentityTupleHash(contact.identity);
    const sess = await this.store.getSession(identityHash);
    if (!sess) return;
    const bundle = contact.latestBundle ?? (await this.directory.fetchBundle(contact.inboxId));
    const nowMs = this.nowFn();
    const out = prepareOutbound({
      senderIdentity: identity,
      recipientBundle: bundle,
      expectedIdentity: contact.identity,
      expectedInboxId: contact.inboxId,
      latestEpkUpdate: contact.latestEpkUpdate,
      sessionState: sess.state,
      awaitingFirstReply: false,
      plaintext: encodeEpkUpdatePayload(epkUpdate, nowMs),
      nowMs,
    });
    await this.store.saveSession({ ...sess, state: out.nextState });
    const authMode = contact.deliveryToken ? RELAY_AUTH_MODE.DELIVERY_TOKEN : RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW;
    const token = contact.deliveryToken ?? contact.requestToken ?? new Uint8Array(32);
    this.outbox.enqueue({
      envelopeIdHex: bytesToHex(out.envelopeId),
      destInboxId: contact.inboxId,
      authMode,
      token,
      wireBytes: out.wireBytes,
      createdAtMs: nowMs,
      nextRetryAtMs: nowMs,
      attempts: 0,
    });
    await this.flushOutbox();
  }

  public async forceRehandshake(contactId: string): Promise<void> {
    const contact = await this.store.getContact(contactId);
    if (!contact) return;
    const freshBundle = await this.directory.fetchBundle(contact.inboxId);
    verifyPrekeyBundle(freshBundle, this.nowFn(), { minBundleSeq: contact.minBundleSeq });
    await this.store.upsertContact({ ...contact, latestBundle: freshBundle, minBundleSeq: freshBundle.bundleSeq });
    const identityHash = computeIdentityTupleHash(contact.identity);
    const cur = await this.store.getSession(identityHash);
    if (cur) {
      zeroizeRatchetState(cur.state);
      // Remove stale session so next sendText initiates fresh PQXDH
      const freshStore = this.store as { sessions?: Map<string, ClientSessionRecord> };
      freshStore.sessions?.delete(identityHash);
    }
  }

  public async flushOutbox(): Promise<void> {
    const due = this.outbox.dueItems(this.nowFn());
    if (due.length === 0) return;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${this.relayUrl}/v1/ws/send`);
      let challengeNonce: Uint8Array | null = null;
      let difficulty = 12;
      let idx = 0;

      const sendNext = () => {
        const item = due.at(idx);
        if (!item || !challengeNonce) {
          ws.close();
          resolve();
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

      ws.on("message", (data: Buffer) => {
        const frame = decodeRelayFrame(new Uint8Array(data));
        if (frame.opcode === RELAY_OPCODE.SEND_CHALLENGE) {
          challengeNonce = frame.serverPowNonce;
          difficulty = frame.defaultPowDifficulty;
          sendNext();
        } else if (frame.opcode === RELAY_OPCODE.RELAY_ACCEPT_ACK) {
          const item = due.at(idx);
          if (item) this.outbox.markAcked(item.envelopeIdHex);
          idx += 1;
          sendNext();
        } else if (frame.opcode === RELAY_OPCODE.ERROR) {
          const item = due.at(idx);
          if (item) this.outbox.markRetry(item.envelopeIdHex, this.nowFn());
          idx += 1;
          sendNext();
        }
      });
      ws.on("error", reject);
    });
  }

  public async connectOwner(): Promise<void> {
    const identity = await this.store.getIdentity();
    if (!identity) throw new OrbitCryptoError("INVALID_STATE", "Identity not initialized");

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${this.relayUrl}/v1/ws/owner`);
      this.ownerWs = ws;
      let resolved = false;

      ws.on("message", (data: Buffer) => {
        void (async () => {
          const frame = decodeRelayFrame(new Uint8Array(data));
          if (frame.opcode === RELAY_OPCODE.AUTH_CHALLENGE) {
            const ts = this.nowFn();
            const transcript = buildOwnerAuthTranscript({
              dialedOrigin: this.relayOrigin,
              nonce: frame.nonce,
              inboxId: identity.inboxId,
              deviceId: identity.deviceId,
              clientTsMs: ts,
            });
            const sig = ed25519Sign(transcript, identity.ikSigPriv);
            ws.send(
              encodeRelayFrame({
                opcode: RELAY_OPCODE.AUTH_RESPONSE,
                requestId: 1,
                inboxId: identity.inboxId,
                deviceId: identity.deviceId,
                clientTsMs: ts,
                hasTlsExporter: false,
                tlsExporter: new Uint8Array(32),
                authPub: identity.ikSigPub,
                authSig: sig,
              })
            );
          } else if (frame.opcode === RELAY_OPCODE.AUTH_OK) {
            if (!resolved) {
              resolved = true;
              resolve();
            }
          } else if (frame.opcode === RELAY_OPCODE.DELIVER) {
            await this.handleDeliverFrame(ws, frame);
          }
        })();
      });
      ws.on("error", (err) => {
        if (!resolved) reject(err);
      });
    });
  }

  public disconnectOwner(): void {
    this.ownerWs?.close();
    this.ownerWs = null;
  }

  private async handleDeliverFrame(
    ws: WebSocket,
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
        return [s.identityHash, { sessionId: s.sessionId, identity: ident, state: s.state, awaitingFirstReply: s.awaitingFirstReply }] as const;
      })
    );

    const dedupeSet = this.dedupe.toSet(nowMs);
    const res = receiveEnvelope({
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
    for (const idHex of dedupeSet) {
      if (!this.dedupe.has(idHex, nowMs)) {
        this.dedupe.add(idHex, nowMs);
      }
    }

    if (res.kind === "message") {
      this.dedupe.add(envIdHex, nowMs);
      let finalState = res.state;
      if (res.glarePair) {
        const pruned = pruneGlarePair(res.glarePair, nowMs);
        finalState = pruned.pair.canonicalState;
        for (const r of pruned.retiredStates) zeroizeRatchetState(r);
      }
      await this.store.saveSession({
        sessionId: res.sessionId,
        identityHash: res.identityHash,
        state: finalState,
        awaitingFirstReply: false,
        initCountSent: 0,
      });

      const inner = decodeInnerPayload(unpadPlaintext(res.plaintext));
      const matchedContact = contacts.find((c) => computeIdentityTupleHash(c.identity) === res.identityHash);
      if (inner.type === "TEXT" && inner.text.length > 0 && matchedContact) {
        this.onMessage?.({
          fromContactId: matchedContact.contactId,
          identityHash: res.identityHash,
          text: inner.text,
          sessionId: res.sessionId,
        });
      } else if (inner.type === "EPK_UPDATE" && matchedContact) {
        applyEpkUpdate(this.epkStore, inner.record, matchedContact.identity.ikSigPub, nowMs, {
          contactId: matchedContact.contactId,
          expectedInboxId: matchedContact.inboxId,
          deviceId: matchedContact.identity.deviceId,
        });
        await this.store.upsertContact({ ...matchedContact, latestEpkUpdate: inner.record });
      }
      void shouldSendDeliveryReceipt(inner);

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
