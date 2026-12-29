import { decodePrekeyBundle, verifyPrekeyBundle } from "@orbit/core";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { RELAY_AUTH_MODE } from "@orbit/relay-protocol";
import { countLeadingZeroBits, type TokenVerifier, verifyEd25519Raw } from "./auth.js";

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function directoryMutationTranscript(
  action: string,
  inboxHex: string,
  body: Readonly<Record<string, unknown>>,
  target = ""
): Uint8Array {
  const fields = Object.fromEntries(Object.entries(body).filter(([key]) => key !== "ownerSigHex"));
  const digest = createHash("sha256").update(canonicalJson(fields)).digest("hex");
  return Buffer.from(`Orbit-Dir-Mutation-v1|${action}|${inboxHex}|${target}|${digest}`);
}

export interface SqlExecutor {
  query(sql: string, params?: readonly unknown[]): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
}

function strField(obj: Record<string, unknown>, key: string): string {
  const v = new Map(Object.entries(obj)).get(key);
  return typeof v === "string" ? v : "";
}

function numField(obj: Record<string, unknown>, key: string, fallback = 0): number {
  const v = new Map(Object.entries(obj)).get(key);
  return typeof v === "number" ? v : fallback;
}

export interface DirectoryOtkRecord {
  readonly keyId: number;
  readonly pubHex: string;
  readonly sigHex: string;
}

export interface DirectoryPqOtkRecord {
  readonly keyId: number;
  readonly pubHex: string;
  readonly sigHex: string;
}

export interface DirectoryBundleRecord {
  readonly inboxHex: string;
  readonly bundleSeq: number;
  readonly epkId: number;
  readonly epkPubHex: string;
  readonly epkExpiresAtMs: number;
  readonly epkRecordSeq: number;
  readonly payloadJson: Record<string, unknown>;
}

export interface DirectoryFetchedBundle {
  readonly inboxHex: string;
  readonly epoch: number;
  readonly bundle: Record<string, unknown>;
  readonly otk?: DirectoryOtkRecord | undefined;
  readonly pqOtk?: DirectoryPqOtkRecord | undefined;
}

export interface DirectoryEnvelopeKeyResponse {
  readonly inboxHex: string;
  readonly epkId: number;
  readonly epkPubHex: string;
  readonly epkExpiresAtMs: number;
  readonly epkRecordSeq: number;
}

export interface DirectoryTokenEntry {
  readonly tokenHashHex: string;
  readonly inboxHex: string;
  readonly authMode: number;
  readonly expiresAtMs: number;
  readonly revokedAtMs?: number | undefined;
}

export interface InboxPin {
  readonly ikSigPubHex: string;
  readonly deviceId: number;
  readonly authPubHashHex: string;
}

export interface DirectoryStore {
  getInboxPin(inboxHex: string): Promise<InboxPin | null>;
  registerInbox(params: {
    readonly inboxHex: string;
    readonly ikSigPubHex: string;
    readonly authPubHashHex: string;
    readonly ikDhPubHex: string;
    readonly deviceId: number;
    readonly nowMs: number;
  }): Promise<{ readonly ok: true; readonly epoch: number } | { readonly ok: false; readonly reason: "EXISTS" }>;

  upsertBundle(params: {
    readonly inboxHex: string;
    readonly bundleSeq: number;
    readonly epkId: number;
    readonly epkPubHex: string;
    readonly epkExpiresAtMs: number;
    readonly epkRecordSeq: number;
    readonly payloadJson: Record<string, unknown>;
    readonly nowMs: number;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: "NOT_FOUND" | "STALE_SEQ" }>;

  replenishOtks(params: {
    readonly inboxHex: string;
    readonly otks: readonly DirectoryOtkRecord[];
    readonly pqOtks: readonly DirectoryPqOtkRecord[];
  }): Promise<{ readonly ok: true; readonly otkCount: number; readonly pqOtkCount: number } | { readonly ok: false; readonly reason: "NOT_FOUND" }>;

  fetchBundle(params: {
    readonly inboxHex: string;
    readonly popOneTimeKeys: boolean;
    readonly nowMs: number;
  }): Promise<DirectoryFetchedBundle | null>;

  fetchEnvelopeKey(inboxHex: string): Promise<DirectoryEnvelopeKeyResponse | null>;

  issueToken(params: {
    readonly tokenHashHex: string;
    readonly inboxHex: string;
    readonly authMode: number;
    readonly nowMs: number;
    readonly expiresAtMs: number;
  }): Promise<boolean>;

  revokeToken(inboxHex: string, tokenHashHex: string, nowMs: number): Promise<boolean>;

  lookupToken(tokenHashHex: string, nowMs: number): Promise<DirectoryTokenEntry | null>;

  deleteInbox(inboxHex: string, nowMs: number): Promise<boolean>;

  rotateInbox(params: {
    readonly oldInboxHex: string;
    readonly newInboxHex: string;
    readonly nowMs: number;
  }): Promise<{ readonly ok: true; readonly epoch: number } | { readonly ok: false; readonly reason: "NOT_FOUND" | "CONFLICT" }>;
}

export class InMemoryDirectoryStore implements DirectoryStore {
  private readonly inboxes = new Map<
    string,
    {
      ikSigPubHex: string;
      authPubHashHex: string;
      ikDhPubHex: string;
      deviceId: number;
      epoch: number;
      createdAtMs: number;
      lastActiveAtMs: number;
      deletedAtMs?: number;
    }
  >();
  private readonly bundles = new Map<string, DirectoryBundleRecord>();
  private readonly otks = new Map<string, DirectoryOtkRecord[]>();
  private readonly pqOtks = new Map<string, DirectoryPqOtkRecord[]>();
  private readonly tokens = new Map<string, DirectoryTokenEntry>();

  public getInboxPin(inboxHex: string): Promise<InboxPin | null> {
    const row = this.inboxes.get(inboxHex);
    return Promise.resolve(row && row.deletedAtMs === undefined ? row : null);
  }

  public registerInbox(params: {
    readonly inboxHex: string;
    readonly ikSigPubHex: string;
    readonly authPubHashHex: string;
    readonly ikDhPubHex: string;
    readonly deviceId: number;
    readonly nowMs: number;
  }): Promise<{ readonly ok: true; readonly epoch: number } | { readonly ok: false; readonly reason: "EXISTS" }> {
    const existing = this.inboxes.get(params.inboxHex);
    if (existing) {
      return Promise.resolve({ ok: false, reason: "EXISTS" });
    }
    this.inboxes.set(params.inboxHex, {
      ikSigPubHex: params.ikSigPubHex,
      authPubHashHex: params.authPubHashHex,
      ikDhPubHex: params.ikDhPubHex,
      deviceId: params.deviceId,
      epoch: 1,
      createdAtMs: params.nowMs,
      lastActiveAtMs: params.nowMs,
    });
    this.otks.set(params.inboxHex, []);
    this.pqOtks.set(params.inboxHex, []);
    return Promise.resolve({ ok: true, epoch: 1 });
  }

  public upsertBundle(params: {
    readonly inboxHex: string;
    readonly bundleSeq: number;
    readonly epkId: number;
    readonly epkPubHex: string;
    readonly epkExpiresAtMs: number;
    readonly epkRecordSeq: number;
    readonly payloadJson: Record<string, unknown>;
    readonly nowMs: number;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: "NOT_FOUND" | "STALE_SEQ" }> {
    const inbox = this.inboxes.get(params.inboxHex);
    if (!inbox || inbox.deletedAtMs !== undefined) {
      return Promise.resolve({ ok: false, reason: "NOT_FOUND" });
    }
    const existing = this.bundles.get(params.inboxHex);
    if (existing && params.bundleSeq <= existing.bundleSeq) {
      return Promise.resolve({ ok: false, reason: "STALE_SEQ" });
    }
    this.bundles.set(params.inboxHex, {
      inboxHex: params.inboxHex,
      bundleSeq: params.bundleSeq,
      epkId: params.epkId,
      epkPubHex: params.epkPubHex,
      epkExpiresAtMs: params.epkExpiresAtMs,
      epkRecordSeq: params.epkRecordSeq,
      payloadJson: params.payloadJson,
    });
    inbox.lastActiveAtMs = params.nowMs;
    return Promise.resolve({ ok: true });
  }

  public replenishOtks(params: {
    readonly inboxHex: string;
    readonly otks: readonly DirectoryOtkRecord[];
    readonly pqOtks: readonly DirectoryPqOtkRecord[];
  }): Promise<{ readonly ok: true; readonly otkCount: number; readonly pqOtkCount: number } | { readonly ok: false; readonly reason: "NOT_FOUND" }> {
    const inbox = this.inboxes.get(params.inboxHex);
    if (!inbox || inbox.deletedAtMs !== undefined) {
      return Promise.resolve({ ok: false, reason: "NOT_FOUND" });
    }
    const otkList = this.otks.get(params.inboxHex) ?? [];
    for (const o of params.otks) {
      if (!otkList.some((x) => x.keyId === o.keyId)) otkList.push(o);
    }
    this.otks.set(params.inboxHex, otkList);

    const pqList = this.pqOtks.get(params.inboxHex) ?? [];
    for (const p of params.pqOtks) {
      if (!pqList.some((x) => x.keyId === p.keyId)) pqList.push(p);
    }
    this.pqOtks.set(params.inboxHex, pqList);

    return Promise.resolve({ ok: true, otkCount: otkList.length, pqOtkCount: pqList.length });
  }

  public fetchBundle(params: {
    readonly inboxHex: string;
    readonly popOneTimeKeys: boolean;
    readonly nowMs: number;
  }): Promise<DirectoryFetchedBundle | null> {
    const inbox = this.inboxes.get(params.inboxHex);
    const bundle = this.bundles.get(params.inboxHex);
    if (!inbox || inbox.deletedAtMs !== undefined || !bundle) {
      return Promise.resolve(null);
    }
    inbox.lastActiveAtMs = params.nowMs;
    if (!params.popOneTimeKeys) {
      return Promise.resolve({
        inboxHex: params.inboxHex,
        epoch: inbox.epoch,
        bundle: bundle.payloadJson,
      });
    }
    const otk = this.otks.get(params.inboxHex)?.shift();
    const pqOtk = this.pqOtks.get(params.inboxHex)?.shift();
    return Promise.resolve({
      inboxHex: params.inboxHex,
      epoch: inbox.epoch,
      bundle: bundle.payloadJson,
      otk,
      pqOtk,
    });
  }

  public fetchEnvelopeKey(inboxHex: string): Promise<DirectoryEnvelopeKeyResponse | null> {
    const inbox = this.inboxes.get(inboxHex);
    const bundle = this.bundles.get(inboxHex);
    if (!inbox || inbox.deletedAtMs !== undefined || !bundle) {
      return Promise.resolve(null);
    }
    return Promise.resolve({
      inboxHex,
      epkId: bundle.epkId,
      epkPubHex: bundle.epkPubHex,
      epkExpiresAtMs: bundle.epkExpiresAtMs,
      epkRecordSeq: bundle.epkRecordSeq,
    });
  }

  public issueToken(params: {
    readonly tokenHashHex: string;
    readonly inboxHex: string;
    readonly authMode: number;
    readonly nowMs: number;
    readonly expiresAtMs: number;
  }): Promise<boolean> {
    const inbox = this.inboxes.get(params.inboxHex);
    if (!inbox || inbox.deletedAtMs !== undefined) return Promise.resolve(false);
    this.tokens.set(params.tokenHashHex, {
      tokenHashHex: params.tokenHashHex,
      inboxHex: params.inboxHex,
      authMode: params.authMode,
      expiresAtMs: params.expiresAtMs,
    });
    return Promise.resolve(true);
  }

  public revokeToken(inboxHex: string, tokenHashHex: string, nowMs: number): Promise<boolean> {
    const t = this.tokens.get(tokenHashHex);
    if (!t || t.inboxHex !== inboxHex) return Promise.resolve(false);
    this.tokens.set(tokenHashHex, { ...t, revokedAtMs: nowMs });
    return Promise.resolve(true);
  }

  public lookupToken(tokenHashHex: string, nowMs: number): Promise<DirectoryTokenEntry | null> {
    const t = this.tokens.get(tokenHashHex);
    if (!t || t.revokedAtMs !== undefined || t.expiresAtMs <= nowMs) return Promise.resolve(null);
    return Promise.resolve(t);
  }

  public deleteInbox(inboxHex: string, nowMs: number): Promise<boolean> {
    const inbox = this.inboxes.get(inboxHex);
    if (!inbox || inbox.deletedAtMs !== undefined) return Promise.resolve(false);
    inbox.deletedAtMs = nowMs;
    this.bundles.delete(inboxHex);
    this.otks.delete(inboxHex);
    this.pqOtks.delete(inboxHex);
    for (const [k, v] of this.tokens.entries()) {
      if (v.inboxHex === inboxHex) {
        this.tokens.set(k, { ...v, revokedAtMs: nowMs });
      }
    }
    return Promise.resolve(true);
  }

  public rotateInbox(params: {
    readonly oldInboxHex: string;
    readonly newInboxHex: string;
    readonly nowMs: number;
  }): Promise<{ readonly ok: true; readonly epoch: number } | { readonly ok: false; readonly reason: "NOT_FOUND" | "CONFLICT" }> {
    const oldInbox = this.inboxes.get(params.oldInboxHex);
    if (!oldInbox || oldInbox.deletedAtMs !== undefined) return Promise.resolve({ ok: false, reason: "NOT_FOUND" });
    if (this.inboxes.has(params.newInboxHex)) return Promise.resolve({ ok: false, reason: "CONFLICT" });

    const newEpoch = oldInbox.epoch + 1;
    this.inboxes.set(params.oldInboxHex, { ...oldInbox, deletedAtMs: params.nowMs });
    this.inboxes.set(params.newInboxHex, {
      ...oldInbox,
      epoch: newEpoch,
      lastActiveAtMs: params.nowMs,
    });
    this.bundles.delete(params.oldInboxHex);
    this.otks.delete(params.oldInboxHex);
    this.pqOtks.delete(params.oldInboxHex);

    for (const [k, v] of this.tokens.entries()) {
      if (v.inboxHex === params.oldInboxHex && v.revokedAtMs === undefined) {
        this.tokens.set(k, { ...v, revokedAtMs: params.nowMs });
      }
    }
    return Promise.resolve({ ok: true, epoch: newEpoch });
  }
}

/**
 * Postgres-backed DirectoryStore using parameterized SQL (`apps/relay/migrations/001_init.sql`).
 */
export class PostgresDirectoryStore implements DirectoryStore {
  private readonly sql: SqlExecutor;

  public constructor(sql: SqlExecutor) {
    this.sql = sql;
  }

  public async getInboxPin(inboxHex: string): Promise<InboxPin | null> {
    const result = await this.sql.query(
      `SELECT encode(ik_sig_pub, 'hex') AS ik_sig_pub_hex, device_id,
              encode(auth_pub_hash, 'hex') AS auth_pub_hash_hex
         FROM inboxes WHERE inbox_id = decode($1, 'hex') AND deleted_at_ms IS NULL`,
      [inboxHex]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      ikSigPubHex: strField(row, "ik_sig_pub_hex"),
      authPubHashHex: strField(row, "auth_pub_hash_hex"),
      deviceId: numField(row, "device_id"),
    };
  }

  public async registerInbox(params: {
    readonly inboxHex: string;
    readonly ikSigPubHex: string;
    readonly authPubHashHex: string;
    readonly ikDhPubHex: string;
    readonly deviceId: number;
    readonly nowMs: number;
  }): Promise<{ readonly ok: true; readonly epoch: number } | { readonly ok: false; readonly reason: "EXISTS" }> {
    const res = await this.sql.query(
      `INSERT INTO inboxes (inbox_id, ik_sig_pub, ik_dh_pub, device_id, epoch, created_at_ms, last_active_at_ms, auth_pub_hash)
       VALUES (decode($1, 'hex'), decode($2, 'hex'), decode($3, 'hex'), $4, 1, $5, $5, decode($6, 'hex'))
       ON CONFLICT (inbox_id) DO NOTHING
       RETURNING epoch`,
      [params.inboxHex, params.ikSigPubHex, params.ikDhPubHex, params.deviceId, params.nowMs, params.authPubHashHex]
    );
    const row = res.rows.at(0);
    if (!row) return { ok: false, reason: "EXISTS" };
    return { ok: true, epoch: Number(row["epoch"] ?? 1) };
  }

  public async upsertBundle(params: {
    readonly inboxHex: string;
    readonly bundleSeq: number;
    readonly epkId: number;
    readonly epkPubHex: string;
    readonly epkExpiresAtMs: number;
    readonly epkRecordSeq: number;
    readonly payloadJson: Record<string, unknown>;
    readonly nowMs: number;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: "NOT_FOUND" | "STALE_SEQ" }> {
    const inboxCheck = await this.sql.query(
      `SELECT deleted_at_ms FROM inboxes WHERE inbox_id = decode($1, 'hex')`,
      [params.inboxHex]
    );
    const inboxRow = inboxCheck.rows.at(0);
    if (!inboxRow || inboxRow["deleted_at_ms"] !== null) {
      return { ok: false, reason: "NOT_FOUND" };
    }
    const res = await this.sql.query(
      `INSERT INTO bundles (inbox_id, bundle_seq, epk_id, epk_pub, epk_expires_at_ms, epk_record_seq, bundle_json, updated_at_ms)
       VALUES (decode($1, 'hex'), $2, $3, decode($4, 'hex'), $5, $6, $7::jsonb, $8)
       ON CONFLICT (inbox_id) DO UPDATE
         SET bundle_seq = EXCLUDED.bundle_seq,
             epk_id = EXCLUDED.epk_id,
             epk_pub = EXCLUDED.epk_pub,
             epk_expires_at_ms = EXCLUDED.epk_expires_at_ms,
             epk_record_seq = EXCLUDED.epk_record_seq,
             bundle_json = EXCLUDED.bundle_json,
             updated_at_ms = EXCLUDED.updated_at_ms
         WHERE EXCLUDED.bundle_seq > bundles.bundle_seq
       RETURNING bundle_seq`,
      [
        params.inboxHex,
        params.bundleSeq,
        params.epkId,
        params.epkPubHex,
        params.epkExpiresAtMs,
        params.epkRecordSeq,
        JSON.stringify(params.payloadJson),
        params.nowMs,
      ]
    );
    if (res.rows.length === 0) return { ok: false, reason: "STALE_SEQ" };
    await this.sql.query(`UPDATE inboxes SET last_active_at_ms = $2 WHERE inbox_id = decode($1, 'hex')`, [
      params.inboxHex,
      params.nowMs,
    ]);
    return { ok: true };
  }

  public async replenishOtks(params: {
    readonly inboxHex: string;
    readonly otks: readonly DirectoryOtkRecord[];
    readonly pqOtks: readonly DirectoryPqOtkRecord[];
  }): Promise<{ readonly ok: true; readonly otkCount: number; readonly pqOtkCount: number } | { readonly ok: false; readonly reason: "NOT_FOUND" }> {
    const check = await this.sql.query(`SELECT 1 FROM inboxes WHERE inbox_id = decode($1, 'hex') AND deleted_at_ms IS NULL`, [
      params.inboxHex,
    ]);
    if (check.rows.length === 0) return { ok: false, reason: "NOT_FOUND" };
    for (const o of params.otks) {
      await this.sql.query(
        `INSERT INTO one_time_keys (inbox_id, key_id, otk_json)
         VALUES (decode($1, 'hex'), $2, $3::jsonb)
         ON CONFLICT (inbox_id, key_id) DO NOTHING`,
        [params.inboxHex, o.keyId, JSON.stringify(o)]
      );
    }
    for (const p of params.pqOtks) {
      await this.sql.query(
        `INSERT INTO pq_one_time_keys (inbox_id, key_id, pq_otk_json)
         VALUES (decode($1, 'hex'), $2, $3::jsonb)
         ON CONFLICT (inbox_id, key_id) DO NOTHING`,
        [params.inboxHex, p.keyId, JSON.stringify(p)]
      );
    }
    const c1 = await this.sql.query(`SELECT COUNT(*)::int AS cnt FROM one_time_keys WHERE inbox_id = decode($1, 'hex')`, [
      params.inboxHex,
    ]);
    const c2 = await this.sql.query(`SELECT COUNT(*)::int AS cnt FROM pq_one_time_keys WHERE inbox_id = decode($1, 'hex')`, [
      params.inboxHex,
    ]);
    return { ok: true, otkCount: Number(c1.rows.at(0)?.["cnt"] ?? 0), pqOtkCount: Number(c2.rows.at(0)?.["cnt"] ?? 0) };
  }

  public async fetchBundle(params: {
    readonly inboxHex: string;
    readonly popOneTimeKeys: boolean;
    readonly nowMs: number;
  }): Promise<DirectoryFetchedBundle | null> {
    const res = await this.sql.query(
      `SELECT i.epoch, b.bundle_json
       FROM inboxes i
       JOIN bundles b ON b.inbox_id = i.inbox_id
       WHERE i.inbox_id = decode($1, 'hex') AND i.deleted_at_ms IS NULL`,
      [params.inboxHex]
    );
    const row = res.rows.at(0);
    if (!row) return null;
    await this.sql.query(`UPDATE inboxes SET last_active_at_ms = $2 WHERE inbox_id = decode($1, 'hex')`, [
      params.inboxHex,
      params.nowMs,
    ]);
    const bundleJson = (row["bundle_json"] ?? {}) as Record<string, unknown>;
    if (!params.popOneTimeKeys) {
      return { inboxHex: params.inboxHex, epoch: Number(row["epoch"] ?? 1), bundle: bundleJson };
    }
    const otkRes = await this.sql.query(
      `DELETE FROM one_time_keys
       WHERE id = (
         SELECT id FROM one_time_keys WHERE inbox_id = decode($1, 'hex') ORDER BY id ASC LIMIT 1 FOR UPDATE SKIP LOCKED
       )
       RETURNING otk_json`,
      [params.inboxHex]
    );
    const pqRes = await this.sql.query(
      `DELETE FROM pq_one_time_keys
       WHERE id = (
         SELECT id FROM pq_one_time_keys WHERE inbox_id = decode($1, 'hex') ORDER BY id ASC LIMIT 1 FOR UPDATE SKIP LOCKED
       )
       RETURNING pq_otk_json`,
      [params.inboxHex]
    );
    return {
      inboxHex: params.inboxHex,
      epoch: Number(row["epoch"] ?? 1),
      bundle: bundleJson,
      otk: otkRes.rows.at(0)?.["otk_json"] as DirectoryOtkRecord | undefined,
      pqOtk: pqRes.rows.at(0)?.["pq_otk_json"] as DirectoryPqOtkRecord | undefined,
    };
  }

  public async fetchEnvelopeKey(inboxHex: string): Promise<DirectoryEnvelopeKeyResponse | null> {
    const res = await this.sql.query(
      `SELECT b.epk_id, encode(b.epk_pub, 'hex') AS epk_pub_hex, b.epk_expires_at_ms, b.epk_record_seq
       FROM inboxes i
       JOIN bundles b ON b.inbox_id = i.inbox_id
       WHERE i.inbox_id = decode($1, 'hex') AND i.deleted_at_ms IS NULL`,
      [inboxHex]
    );
    const row = res.rows.at(0);
    if (!row) return null;
    return {
      inboxHex,
      epkId: Number(row["epk_id"] ?? 0),
      epkPubHex: strField(row, "epk_pub_hex"),
      epkExpiresAtMs: Number(row["epk_expires_at_ms"] ?? 0),
      epkRecordSeq: Number(row["epk_record_seq"] ?? 0),
    };
  }

  public async issueToken(params: {
    readonly tokenHashHex: string;
    readonly inboxHex: string;
    readonly authMode: number;
    readonly nowMs: number;
    readonly expiresAtMs: number;
  }): Promise<boolean> {
    const res = await this.sql.query(
      `INSERT INTO tokens (token_hash, inbox_id, auth_mode, created_at_ms, expires_at_ms)
       SELECT decode($1, 'hex'), inbox_id, $3, $4, $5
       FROM inboxes
       WHERE inbox_id = decode($2, 'hex') AND deleted_at_ms IS NULL
       RETURNING token_hash`,
      [params.tokenHashHex, params.inboxHex, params.authMode, params.nowMs, params.expiresAtMs]
    );
    return res.rows.length > 0;
  }

  public async revokeToken(inboxHex: string, tokenHashHex: string, nowMs: number): Promise<boolean> {
    const res = await this.sql.query(
      `UPDATE tokens SET revoked_at_ms = $3
       WHERE token_hash = decode($1, 'hex') AND inbox_id = decode($2, 'hex') AND revoked_at_ms IS NULL
       RETURNING token_hash`,
      [tokenHashHex, inboxHex, nowMs]
    );
    return res.rows.length > 0;
  }

  public async lookupToken(tokenHashHex: string, nowMs: number): Promise<DirectoryTokenEntry | null> {
    const res = await this.sql.query(
      `SELECT encode(inbox_id, 'hex') AS inbox_hex, auth_mode, expires_at_ms
       FROM tokens
       WHERE token_hash = decode($1, 'hex') AND revoked_at_ms IS NULL AND expires_at_ms > $2`,
      [tokenHashHex, nowMs]
    );
    const row = res.rows.at(0);
    if (!row) return null;
    return {
      tokenHashHex,
      inboxHex: strField(row, "inbox_hex"),
      authMode: Number(row["auth_mode"] ?? 0),
      expiresAtMs: Number(row["expires_at_ms"] ?? 0),
    };
  }

  public async deleteInbox(inboxHex: string, nowMs: number): Promise<boolean> {
    const res = await this.sql.query(
      `UPDATE inboxes SET deleted_at_ms = $2 WHERE inbox_id = decode($1, 'hex') AND deleted_at_ms IS NULL RETURNING inbox_id`,
      [inboxHex, nowMs]
    );
    if (res.rows.length === 0) return false;
    await this.sql.query(`UPDATE tokens SET revoked_at_ms = $2 WHERE inbox_id = decode($1, 'hex') AND revoked_at_ms IS NULL`, [
      inboxHex,
      nowMs,
    ]);
    return true;
  }

  public async rotateInbox(params: {
    readonly oldInboxHex: string;
    readonly newInboxHex: string;
    readonly nowMs: number;
  }): Promise<{ readonly ok: true; readonly epoch: number } | { readonly ok: false; readonly reason: "NOT_FOUND" | "CONFLICT" }> {
    const res = await this.sql.query(
      `WITH original AS (
         SELECT * FROM inboxes WHERE inbox_id = decode($1, 'hex') AND deleted_at_ms IS NULL FOR UPDATE
       ), destination AS (
         INSERT INTO inboxes (inbox_id, ik_sig_pub, ik_dh_pub, auth_pub_hash, device_id, epoch, created_at_ms, last_active_at_ms)
         SELECT decode($2, 'hex'), ik_sig_pub, ik_dh_pub, auth_pub_hash, device_id, epoch + 1, $3, $3 FROM original
         ON CONFLICT (inbox_id) DO NOTHING RETURNING epoch
       ), tombstone AS (
         UPDATE inboxes SET deleted_at_ms = $3
         WHERE inbox_id = decode($1, 'hex') AND EXISTS (SELECT 1 FROM destination)
       ), revoked AS (
         UPDATE tokens SET revoked_at_ms = $3 WHERE inbox_id = decode($1, 'hex') AND revoked_at_ms IS NULL
           AND EXISTS (SELECT 1 FROM destination)
       )
       SELECT epoch, false AS conflict FROM destination
       UNION ALL
       SELECT epoch, true FROM original WHERE NOT EXISTS (SELECT 1 FROM destination)`,
      [params.oldInboxHex, params.newInboxHex, params.nowMs]
    );
    const row = res.rows.at(0);
    if (!row) return { ok: false, reason: "NOT_FOUND" };
    if (row["conflict"] === true) return { ok: false, reason: "CONFLICT" };
    return { ok: true, epoch: Number(row["epoch"] ?? 1) };
  }
}

/**
 * TokenVerifier backed by DirectoryStore with <= 5,000 ms positive/negative cache
 * and Postgres/store cache-miss lookup (RELAY_PROTOCOL.md §3.2 & #23).
 */
export class DirectoryTokenVerifier implements TokenVerifier {
  private readonly store: DirectoryStore;
  private readonly cacheTtlMs: number;
  private readonly cache = new Map<string, { readonly entry: DirectoryTokenEntry | null; readonly cachedAtMs: number }>();

  public constructor(store: DirectoryStore, cacheTtlMs = 2000) {
    this.store = store;
    this.cacheTtlMs = Math.min(cacheTtlMs, 5000);
  }

  public invalidateTokenHash(tokenHashHex: string): void {
    this.cache.delete(tokenHashHex);
  }

  public clearCache(): void {
    this.cache.clear();
  }

  public async verifyToken(destInboxHex: string, authMode: number, token: Uint8Array, nowMs: number): Promise<boolean> {
    if (token.length !== 32) return false;
    if (authMode !== RELAY_AUTH_MODE.DELIVERY_TOKEN && authMode !== RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW) {
      return false;
    }
    const tokenHashHex = createHash("sha256").update(token).digest("hex");
    const cached = this.cache.get(tokenHashHex);
    if (cached && nowMs - cached.cachedAtMs <= this.cacheTtlMs) {
      const e = cached.entry;
      return e !== null && e.inboxHex === destInboxHex && e.authMode === authMode && e.expiresAtMs > nowMs;
    }
    const entry = await this.store.lookupToken(tokenHashHex, nowMs);
    this.cache.set(tokenHashHex, { entry, cachedAtMs: nowMs });
    return entry !== null && entry.inboxHex === destInboxHex && entry.authMode === authMode && entry.expiresAtMs > nowMs;
  }
}

export interface DirectoryHttpOptions {
  readonly store: DirectoryStore;
  readonly tokenVerifier?: DirectoryTokenVerifier;
  readonly powSecret?: Uint8Array;
  readonly defaultPowDifficulty?: number;
  readonly nowFn?: () => number;
}

export class DirectoryHttpHandler {
  private readonly store: DirectoryStore;
  private readonly tokenVerifier: DirectoryTokenVerifier | undefined;
  private readonly powSecret: Uint8Array;
  private readonly defaultPowDifficulty: number;
  private readonly nowFn: () => number;

  public constructor(options: DirectoryHttpOptions) {
    this.store = options.store;
    this.tokenVerifier = options.tokenVerifier;
    this.powSecret = options.powSecret ?? randomBytes(32);
    this.defaultPowDifficulty = options.defaultPowDifficulty ?? 8;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  public issuePowChallenge(destInboxHex: string): {
    readonly powEpochBucket: number;
    readonly challengeMacHex: string;
    readonly difficulty: number;
  } {
    const powEpochBucket = Math.floor(this.nowFn() / 60_000);
    const mac = createHmac("sha256", this.powSecret)
      .update(`Orbit-HTTP-PoW-v1|${String(powEpochBucket)}|${destInboxHex}`)
      .digest("hex");
    return { powEpochBucket, challengeMacHex: mac, difficulty: this.defaultPowDifficulty };
  }

  public verifyHttpPow(destInboxHex: string, powEpochBucket: number, challengeMacHex: string, powNonce: string | number): boolean {
    const currentBucket = Math.floor(this.nowFn() / 60_000);
    if (Math.abs(currentBucket - powEpochBucket) > 1) return false;
    const expectedMac = createHmac("sha256", this.powSecret)
      .update(`Orbit-HTTP-PoW-v1|${String(powEpochBucket)}|${destInboxHex}`)
      .digest();
    const gotMac = Buffer.from(challengeMacHex, "hex");
    if (gotMac.length !== expectedMac.length || !timingSafeEqual(gotMac, expectedMac)) return false;

    const digest = createHash("sha256")
      .update(`Orbit-HTTP-PoW-Sol-v1|${challengeMacHex}|${destInboxHex}|${String(powNonce)}`)
      .digest();
    return countLeadingZeroBits(new Uint8Array(digest)) >= this.defaultPowDifficulty;
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > 256 * 1024) throw new Error("Directory request too large");
      chunks.push(bytes);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    return (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
  }

  private async verifyOwnerSig(action: string, inboxHex: string, body: Readonly<Record<string, unknown>>, target = ""): Promise<boolean> {
    if (!/^[0-9a-f]{32}$/.test(inboxHex)) return false;
    const pin = await this.store.getInboxPin(inboxHex);
    if (!pin) return false;
    const { ikSigPubHex } = pin;
    const pub = new Uint8Array(Buffer.from(ikSigPubHex, "hex"));
    const sig = Buffer.from(strField(body, "ownerSigHex"), "hex");
    return verifyEd25519Raw(pub, directoryMutationTranscript(action, inboxHex, body, target), sig);
  }

  public async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const urlStr = req.url ?? "/";
    const [pathOnly] = urlStr.split("?");
    if (!pathOnly?.startsWith("/v1/directory")) return false;
    const method = (req.method ?? "GET").toUpperCase();
    const nowMs = this.nowFn();

    if (method === "GET" && pathOnly === "/v1/directory/pow-challenge") {
      const u = new URL(urlStr, "http://localhost");
      const inboxHex = u.searchParams.get("inboxId") ?? "0".repeat(32);
      this.sendJson(res, 200, this.issuePowChallenge(inboxHex));
      return true;
    }

    if (method === "POST" && pathOnly === "/v1/directory/register") {
      const body = await this.readJsonBody(req);
      const inboxHex = strField(body, "inboxHex");
      if (
        !this.verifyHttpPow(
          inboxHex,
          numField(body, "powEpochBucket", -1),
          strField(body, "challengeMacHex"),
          strField(body, "powNonce")
        )
      ) {
        this.sendJson(res, 429, { error: "POW_REQUIRED" });
        return true;
      }
      const authPubHashHex = strField(body, "authPubHashHex");
      const ikSigPubHex = strField(body, "ikSigPubHex");
      const ikDhPubHex = strField(body, "ikDhPubHex");
      const deviceId = numField(body, "deviceId", 1);
      const bundleHex = strField(body, "bundleHex");
      try {
        if (!/^[0-9a-f]{64}$/.test(authPubHashHex) || bundleHex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(bundleHex)) {
          throw new Error("Invalid registration fields");
        }
        const bundle = verifyPrekeyBundle(decodePrekeyBundle(Buffer.from(bundleHex, "hex")), nowMs);
        const proof = Buffer.from(`Orbit-Dir-Register-v1|${inboxHex}|${authPubHashHex}`);
        if (Buffer.from(bundle.inboxId).toString("hex") !== inboxHex ||
            Buffer.from(bundle.ikSigPub).toString("hex") !== ikSigPubHex ||
            Buffer.from(bundle.ikDhPub).toString("hex") !== ikDhPubHex ||
            bundle.deviceId !== deviceId ||
            !verifyEd25519Raw(bundle.ikSigPub, proof, Buffer.from(strField(body, "ownerSigHex"), "hex"))) {
          throw new Error("Invalid registration proof");
        }
      } catch {
        this.sendJson(res, 400, { error: "INVALID_REGISTRATION" });
        return true;
      }
      const reg = await this.store.registerInbox({
        authPubHashHex,
        inboxHex,
        ikSigPubHex,
        ikDhPubHex,
        deviceId,
        nowMs,
      });
      if (!reg.ok) {
        this.sendJson(res, 409, { error: "INBOX_EXISTS" });
        return true;
      }
      this.sendJson(res, 201, { ok: true, epoch: reg.epoch });
      return true;
    }

    if (method === "PUT" && pathOnly === "/v1/directory/bundle") {
      const body = await this.readJsonBody(req);
      const inboxHex = strField(body, "inboxHex");
      if (!await this.verifyOwnerSig("Bundle", inboxHex, body)) {
        this.sendJson(res, 401, { error: "UNAUTHORIZED" });
        return true;
      }
      const rawPayload = body["payloadJson"];
      const payloadJson = rawPayload && typeof rawPayload === "object" ? (rawPayload as Record<string, unknown>) : {};
      const resUp = await this.store.upsertBundle({
        inboxHex,
        bundleSeq: numField(body, "bundleSeq", 0),
        epkId: numField(body, "epkId", 0),
        epkPubHex: strField(body, "epkPubHex"),
        epkExpiresAtMs: numField(body, "epkExpiresAtMs", 0),
        epkRecordSeq: numField(body, "epkRecordSeq", 0),
        payloadJson,
        nowMs,
      });
      if (!resUp.ok) {
        this.sendJson(res, resUp.reason === "NOT_FOUND" ? 404 : 409, { error: resUp.reason });
        return true;
      }
      this.sendJson(res, 200, { ok: true });
      return true;
    }

    if (method === "POST" && pathOnly === "/v1/directory/otks") {
      const body = await this.readJsonBody(req);
      const inboxHex = strField(body, "inboxHex");
      if (!await this.verifyOwnerSig("Otks", inboxHex, body)) {
        this.sendJson(res, 401, { error: "UNAUTHORIZED" });
        return true;
      }
      const rep = await this.store.replenishOtks({
        inboxHex,
        otks: Array.isArray(body["otks"]) ? (body["otks"] as DirectoryOtkRecord[]) : [],
        pqOtks: Array.isArray(body["pqOtks"]) ? (body["pqOtks"] as DirectoryPqOtkRecord[]) : [],
      });
      if (!rep.ok) {
        this.sendJson(res, 404, { error: "NOT_FOUND" });
        return true;
      }
      this.sendJson(res, 200, rep);
      return true;
    }

    if (method === "GET" && pathOnly.startsWith("/v1/directory/bundle/")) {
      const inboxHex = pathOnly.slice("/v1/directory/bundle/".length);
      const tokenHex = String(req.headers["x-orbit-token"] ?? "");
      const tokenBytes = Buffer.from(tokenHex, "hex");
      if (tokenBytes.length !== 32) {
        this.sendJson(res, 401, { error: "INVALID_TOKEN" });
        return true;
      }
      const tokenHashHex = createHash("sha256").update(tokenBytes).digest("hex");
      const entry = await this.store.lookupToken(tokenHashHex, nowMs);
      if (!entry || entry.inboxHex !== inboxHex) {
        this.sendJson(res, 401, { error: "INVALID_TOKEN" });
        return true;
      }
      const isDelivery = entry.authMode === RELAY_AUTH_MODE.DELIVERY_TOKEN;
      if (!isDelivery) {
        const powBucket = Number(req.headers["x-orbit-pow-bucket"] ?? -1);
        const powMac = String(req.headers["x-orbit-pow-mac"] ?? "");
        const powNonce = String(req.headers["x-orbit-pow-nonce"] ?? "");
        if (!this.verifyHttpPow(inboxHex, powBucket, powMac, powNonce)) {
          this.sendJson(res, 429, { error: "POW_REQUIRED" });
          return true;
        }
      }
      const fetched = await this.store.fetchBundle({
        inboxHex,
        popOneTimeKeys: isDelivery,
        nowMs,
      });
      if (!fetched) {
        this.sendJson(res, 404, { error: "NOT_FOUND" });
        return true;
      }
      this.sendJson(res, 200, fetched);
      return true;
    }

    if (method === "GET" && pathOnly.startsWith("/v1/directory/envelope-key/")) {
      const inboxHex = pathOnly.slice("/v1/directory/envelope-key/".length);
      const tokenHex = String(req.headers["x-orbit-token"] ?? "");
      const tokenBytes = Buffer.from(tokenHex, "hex");
      if (tokenBytes.length !== 32) {
        this.sendJson(res, 401, { error: "INVALID_TOKEN" });
        return true;
      }
      const tokenHashHex = createHash("sha256").update(tokenBytes).digest("hex");
      const entry = await this.store.lookupToken(tokenHashHex, nowMs);
      if (!entry || entry.inboxHex !== inboxHex) {
        this.sendJson(res, 401, { error: "INVALID_TOKEN" });
        return true;
      }
      const epk = await this.store.fetchEnvelopeKey(inboxHex);
      if (!epk) {
        this.sendJson(res, 404, { error: "NOT_FOUND" });
        return true;
      }
      this.sendJson(res, 200, epk);
      return true;
    }

    if (method === "POST" && pathOnly === "/v1/directory/tokens") {
      const body = await this.readJsonBody(req);
      const inboxHex = strField(body, "inboxHex");
      if (!await this.verifyOwnerSig("IssueToken", inboxHex, body)) {
        this.sendJson(res, 401, { error: "UNAUTHORIZED" });
        return true;
      }
      const ok = await this.store.issueToken({
        tokenHashHex: strField(body, "tokenHashHex"),
        inboxHex,
        authMode: numField(body, "authMode", RELAY_AUTH_MODE.DELIVERY_TOKEN),
        nowMs,
        expiresAtMs: numField(body, "expiresAtMs", nowMs + 86_400_000),
      });
      this.sendJson(res, ok ? 201 : 404, { ok });
      return true;
    }

    if (method === "DELETE" && pathOnly.startsWith("/v1/directory/tokens/")) {
      const tokenHashHex = pathOnly.slice("/v1/directory/tokens/".length);
      const body = await this.readJsonBody(req);
      const inboxHex = strField(body, "inboxHex");
      if (!await this.verifyOwnerSig("RevokeToken", inboxHex, body, tokenHashHex)) {
        this.sendJson(res, 401, { error: "UNAUTHORIZED" });
        return true;
      }
      const ok = await this.store.revokeToken(inboxHex, tokenHashHex, nowMs);
      if (ok) this.tokenVerifier?.invalidateTokenHash(tokenHashHex);
      this.sendJson(res, ok ? 200 : 404, { ok });
      return true;
    }

    if (method === "DELETE" && pathOnly === "/v1/directory/inbox") {
      const body = await this.readJsonBody(req);
      const inboxHex = strField(body, "inboxHex");
      if (!await this.verifyOwnerSig("DeleteInbox", inboxHex, body)) {
        this.sendJson(res, 401, { error: "UNAUTHORIZED" });
        return true;
      }
      const ok = await this.store.deleteInbox(inboxHex, nowMs);
      this.tokenVerifier?.clearCache();
      this.sendJson(res, ok ? 200 : 404, { ok });
      return true;
    }

    if (method === "POST" && pathOnly === "/v1/directory/rotate-inbox") {
      const body = await this.readJsonBody(req);
      const oldInboxHex = strField(body, "oldInboxHex");
      const newInboxHex = strField(body, "newInboxHex");
      if (!await this.verifyOwnerSig("RotateInbox", oldInboxHex, body)) {
        this.sendJson(res, 401, { error: "UNAUTHORIZED" });
        return true;
      }
      const rot = await this.store.rotateInbox({ oldInboxHex, newInboxHex, nowMs });
      if (!rot.ok) {
        this.sendJson(res, rot.reason === "NOT_FOUND" ? 404 : 409, { error: rot.reason });
        return true;
      }
      this.tokenVerifier?.clearCache();
      this.sendJson(res, 200, rot);
      return true;
    }

    this.sendJson(res, 404, { error: "NOT_FOUND" });
    return true;
  }
}
