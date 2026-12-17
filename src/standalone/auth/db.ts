import crypto from "crypto";
import fs from "fs";
import path from "path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  CompiledPolicy,
  normalizePolicySpec,
  type PolicySpec,
} from "./policy";

export const OPAQUE_TOKEN_PREFIX = "orra_";
const AUDIT_LOG_MAX_ROWS = 10_000;
const LAST_USED_THROTTLE_SECONDS = 60;

export interface TokenRecord {
  id: string;
  name: string;
  policy: PolicySpec;
  ceiling?: PolicySpec;
  issuerTokenId: string | null;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
}

export interface CreatedToken {
  record: TokenRecord;
  /** Full plaintext bearer token (`orra_<id>_<secret>`), shown only once. */
  token: string;
}

export interface CreateTokenInput {
  name: string;
  policy: PolicySpec;
  ceiling?: PolicySpec;
  issuerTokenId?: string | null;
  /** Lifetime in seconds; null/undefined means no expiry. */
  ttlSeconds?: number | null;
}

export interface FederatedIssuerRecord {
  id: string;
  name: string;
  issuer: string;
  audience: string;
  jwksUrl: string | null;
  publicKeyPem: string | null;
  subjectPattern: string;
  scopeClaim: string;
  ceiling: PolicySpec;
  maxTtlSeconds: number;
  enabled: boolean;
  createdAt: number;
}

export interface AddIssuerInput {
  name: string;
  issuer: string;
  audience: string;
  jwksUrl?: string | null;
  publicKeyPem?: string | null;
  subjectPattern?: string;
  scopeClaim?: string;
  ceiling: PolicySpec;
  maxTtlSeconds?: number;
  enabled?: boolean;
}

export interface AuditEntry {
  id?: number;
  ts: number;
  principalId: string | null;
  principalKind: string | null;
  action: string;
  target: string | null;
  detail: string | null;
}

function asString(val: SQLOutputValue | undefined): string {
  return typeof val === "string" ? val : "";
}

function asNullableString(val: SQLOutputValue | undefined): string | null {
  return typeof val === "string" ? val : null;
}

function asNumber(val: SQLOutputValue | undefined): number {
  if (typeof val === "number") return val;
  if (typeof val === "bigint") return Number(val);
  return 0;
}

function asNullableNumber(val: SQLOutputValue | undefined): number | null {
  if (val === null || val === undefined) return null;
  return asNumber(val);
}

function hashSecret(secret: string): string {
  return crypto.createHash("sha256").update(secret, "utf8").digest("hex");
}

function parseJsonPolicy(raw: string): PolicySpec {
  const parsed: unknown = JSON.parse(raw);
  return normalizePolicySpec(parsed as PolicySpec);
}

function rowToTokenRecord(row: Record<string, SQLOutputValue>): TokenRecord {
  const ceilingRaw = asNullableString(row.ceiling_json);
  return {
    id: asString(row.id),
    name: asString(row.name),
    policy: parseJsonPolicy(asString(row.policy_json)),
    ceiling: ceilingRaw ? parseJsonPolicy(ceilingRaw) : undefined,
    issuerTokenId: asNullableString(row.issuer_token_id),
    createdAt: asNumber(row.created_at),
    expiresAt: asNullableNumber(row.expires_at),
    revokedAt: asNullableNumber(row.revoked_at),
    lastUsedAt: asNullableNumber(row.last_used_at),
  };
}

function rowToIssuerRecord(row: Record<string, SQLOutputValue>): FederatedIssuerRecord {
  return {
    id: asString(row.id),
    name: asString(row.name),
    issuer: asString(row.issuer),
    audience: asString(row.audience),
    jwksUrl: asNullableString(row.jwks_url),
    publicKeyPem: asNullableString(row.public_key_pem),
    subjectPattern: asString(row.subject_pattern) || "*",
    scopeClaim: asString(row.scope_claim) || "scope",
    ceiling: parseJsonPolicy(asString(row.ceiling_json)),
    maxTtlSeconds: asNumber(row.max_ttl_seconds) || 3600,
    enabled: asNumber(row.enabled) !== 0,
    createdAt: asNumber(row.created_at),
  };
}

/**
 * SQLite-backed state store for tokens, federated issuers, JTI revocations,
 * persistent settings (such as `public_url`), and a bounded audit log.
 *
 * Uses WAL mode with a busy timeout so the running HTTP server and out-of-band
 * CLI commands (`docker exec ... obsidian-rest ...`) can read and write
 * concurrently without restarts or file locking races.
 */
export class AuthDatabase {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly nowSeconds: () => number;

  constructor(
    dataDir: string,
    options: { now?: () => number; filename?: string } = {},
  ) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.dbPath = path.join(dataDir, options.filename ?? "state.db");
    this.nowSeconds = () => Math.floor((options.now ? options.now() : Date.now()) / 1000);
    this.db = new DatabaseSync(this.dbPath, { timeout: 5000 });
    this.init();
    try {
      fs.chmodSync(this.dbPath, 0o600);
    } catch {
      // Best-effort permission tightening; some mounted filesystems ignore chmod.
    }
  }

  private init(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        secret_hash TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        ceiling_json TEXT,
        issuer_token_id TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked_at INTEGER,
        last_used_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_tokens_name ON tokens(name);
      CREATE INDEX IF NOT EXISTS idx_tokens_active ON tokens(revoked_at, expires_at);

      CREATE TABLE IF NOT EXISTS federated_issuers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        issuer TEXT NOT NULL,
        audience TEXT NOT NULL,
        jwks_url TEXT,
        public_key_pem TEXT,
        subject_pattern TEXT NOT NULL DEFAULT '*',
        scope_claim TEXT NOT NULL DEFAULT 'scope',
        ceiling_json TEXT NOT NULL,
        max_ttl_seconds INTEGER NOT NULL DEFAULT 3600,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_federated_issuers_issuer ON federated_issuers(issuer);

      CREATE TABLE IF NOT EXISTS revoked_jtis (
        issuer_id TEXT NOT NULL,
        jti TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER NOT NULL,
        PRIMARY KEY (issuer_id, jti)
      );

      CREATE INDEX IF NOT EXISTS idx_revoked_jtis_exp ON revoked_jtis(expires_at);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        principal_id TEXT,
        principal_kind TEXT,
        action TEXT NOT NULL,
        target TEXT,
        detail TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_audit_log_ts ON audit_log(ts);
    `);
  }

  close(): void {
    this.db.close();
  }

  // --- Opaque Tokens ---

  createToken(input: CreateTokenInput): CreatedToken {
    const name = input.name.trim();
    if (!name) throw new Error("Token name must not be empty.");
    const policy = normalizePolicySpec(input.policy);
    const ceiling = input.ceiling ? normalizePolicySpec(input.ceiling) : undefined;
    const now = this.nowSeconds();
    const expiresAt =
      input.ttlSeconds !== undefined && input.ttlSeconds !== null
        ? now + Math.max(1, Math.floor(input.ttlSeconds))
        : null;

    const id = crypto.randomBytes(8).toString("hex");
    const secret = crypto.randomBytes(32).toString("base64url");
    const secretHash = hashSecret(secret);

    this.db
      .prepare(
        `INSERT INTO tokens (
          id, name, secret_hash, policy_json, ceiling_json, issuer_token_id,
          created_at, expires_at, revoked_at, last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        id,
        name,
        secretHash,
        JSON.stringify(policy),
        ceiling ? JSON.stringify(ceiling) : null,
        input.issuerTokenId ?? null,
        now,
        expiresAt,
      );

    const record: TokenRecord = {
      id,
      name,
      policy,
      ceiling,
      issuerTokenId: input.issuerTokenId ?? null,
      createdAt: now,
      expiresAt,
      revokedAt: null,
      lastUsedAt: null,
    };

    return {
      record,
      token: `${OPAQUE_TOKEN_PREFIX}${id}_${secret}`,
    };
  }

  /** Verify a bearer token of the shape `orra_<id>_<secret>`. */
  verifyOpaqueToken(bearerToken: string): {
    record: TokenRecord;
    compiledPolicy: CompiledPolicy;
    compiledCeiling?: CompiledPolicy;
  } | null {
    if (!bearerToken.startsWith(OPAQUE_TOKEN_PREFIX)) return null;
    const rest = bearerToken.slice(OPAQUE_TOKEN_PREFIX.length);
    const sep = rest.indexOf("_");
    if (sep <= 0 || sep === rest.length - 1) return null;
    const id = rest.slice(0, sep);
    const secret = rest.slice(sep + 1);

    const row = this.db
      .prepare(`SELECT * FROM tokens WHERE id = ?`)
      .get(id);
    if (!row) return null;

    const expectedHash = Buffer.from(asString(row.secret_hash), "hex");
    const actualHash = Buffer.from(hashSecret(secret), "hex");
    if (
      expectedHash.length === 0 ||
      expectedHash.length !== actualHash.length ||
      !crypto.timingSafeEqual(expectedHash, actualHash)
    ) {
      return null;
    }

    const record = rowToTokenRecord(row);
    const now = this.nowSeconds();
    if (record.revokedAt !== null) return null;
    if (record.expiresAt !== null && record.expiresAt <= now) return null;

    if (
      record.lastUsedAt === null ||
      now - record.lastUsedAt >= LAST_USED_THROTTLE_SECONDS
    ) {
      try {
        this.db
          .prepare(`UPDATE tokens SET last_used_at = ? WHERE id = ?`)
          .run(now, record.id);
        record.lastUsedAt = now;
      } catch {
        // Non-fatal: auth succeeds even if DB is transiently busy on metadata update.
      }
    }

    return {
      record,
      compiledPolicy: new CompiledPolicy(record.policy),
      compiledCeiling: record.ceiling ? new CompiledPolicy(record.ceiling) : undefined,
    };
  }

  isTokenActive(id: string): boolean {
    const row = this.db
      .prepare(`SELECT revoked_at, expires_at FROM tokens WHERE id = ?`)
      .get(id);
    if (!row) return false;
    if (row.revoked_at !== null && row.revoked_at !== undefined) return false;
    const expiresAt = asNullableNumber(row.expires_at);
    if (expiresAt !== null && expiresAt <= this.nowSeconds()) return false;
    return true;
  }

  getToken(idOrName: string): TokenRecord | null {
    const byId = this.db.prepare(`SELECT * FROM tokens WHERE id = ?`).get(idOrName);
    if (byId) return rowToTokenRecord(byId);
    const byName = this.db
      .prepare(
        `SELECT * FROM tokens WHERE name = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      )
      .get(idOrName);
    if (byName) return rowToTokenRecord(byName);
    return null;
  }

  listTokens(options: { includeRevoked?: boolean; issuerTokenId?: string } = {}): TokenRecord[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (!options.includeRevoked) {
      conditions.push("revoked_at IS NULL");
    }
    if (options.issuerTokenId) {
      conditions.push("issuer_token_id = ?");
      params.push(options.issuerTokenId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM tokens ${where} ORDER BY created_at DESC`)
      .all(...params);
    return rows.map(rowToTokenRecord);
  }

  revokeToken(idOrName: string): TokenRecord | null {
    const existing = this.getToken(idOrName);
    if (!existing) return null;
    if (existing.revokedAt !== null) return existing;
    const now = this.nowSeconds();
    this.db
      .prepare(`UPDATE tokens SET revoked_at = ? WHERE id = ?`)
      .run(now, existing.id);
    return { ...existing, revokedAt: now };
  }

  // --- Federated Issuers & Revoked JTIs ---

  addIssuer(input: AddIssuerInput): FederatedIssuerRecord {
    const name = input.name.trim();
    const issuer = input.issuer.trim();
    const audience = input.audience.trim();
    const jwksUrl = input.jwksUrl?.trim() || null;
    const publicKeyPem = input.publicKeyPem?.trim() || null;

    if (!name) throw new Error("Issuer name must not be empty.");
    if (!issuer) throw new Error("Issuer ('iss') must not be empty.");
    if (!audience) throw new Error("Audience ('aud') must not be empty.");
    if (!jwksUrl && !publicKeyPem) {
      throw new Error("Specify either jwksUrl or publicKeyPem for a federated issuer.");
    }
    if (jwksUrl && !/^https?:\/\/[^/\s]+/i.test(jwksUrl)) {
      throw new Error("jwksUrl must start with http:// or https://.");
    }

    const ceiling = normalizePolicySpec(input.ceiling);
    const maxTtlSeconds = Math.max(60, Math.min(86400, Math.floor(input.maxTtlSeconds ?? 3600)));
    const subjectPattern = input.subjectPattern?.trim() || "*";
    const scopeClaim = input.scopeClaim?.trim() || "scope";
    const enabled = input.enabled ?? true;
    const now = this.nowSeconds();
    const id = crypto.randomBytes(6).toString("hex");

    this.db
      .prepare(
        `INSERT INTO federated_issuers (
          id, name, issuer, audience, jwks_url, public_key_pem,
          subject_pattern, scope_claim, ceiling_json, max_ttl_seconds,
          enabled, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        name,
        issuer,
        audience,
        jwksUrl,
        publicKeyPem,
        subjectPattern,
        scopeClaim,
        JSON.stringify(ceiling),
        maxTtlSeconds,
        enabled ? 1 : 0,
        now,
      );

    return {
      id,
      name,
      issuer,
      audience,
      jwksUrl,
      publicKeyPem,
      subjectPattern,
      scopeClaim,
      ceiling,
      maxTtlSeconds,
      enabled,
      createdAt: now,
    };
  }

  listIssuers(): FederatedIssuerRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM federated_issuers ORDER BY created_at DESC`)
      .all();
    return rows.map(rowToIssuerRecord);
  }

  getEnabledIssuers(): FederatedIssuerRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM federated_issuers WHERE enabled = 1 ORDER BY created_at DESC`)
      .all();
    return rows.map(rowToIssuerRecord);
  }

  getIssuer(idOrName: string): FederatedIssuerRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM federated_issuers WHERE id = ? OR name = ? LIMIT 1`)
      .get(idOrName, idOrName);
    return row ? rowToIssuerRecord(row) : null;
  }

  removeIssuer(idOrName: string): FederatedIssuerRecord | null {
    const existing = this.getIssuer(idOrName);
    if (!existing) return null;
    this.db.prepare(`DELETE FROM federated_issuers WHERE id = ?`).run(existing.id);
    this.db.prepare(`DELETE FROM revoked_jtis WHERE issuer_id = ?`).run(existing.id);
    return existing;
  }

  revokeJti(issuerId: string, jti: string, expiresAt: number): void {
    const now = this.nowSeconds();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO revoked_jtis (issuer_id, jti, expires_at, revoked_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(issuerId, jti, expiresAt, now);
    this.db.prepare(`DELETE FROM revoked_jtis WHERE expires_at <= ?`).run(now);
  }

  isJtiRevoked(issuerId: string, jti: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 FROM revoked_jtis WHERE issuer_id = ? AND jti = ?`)
      .get(issuerId, jti);
    return row !== undefined;
  }

  // --- Settings ---

  getSetting(key: string): string | null {
    const row = this.db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key);
    return row ? asString(row.value) : null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, this.nowSeconds());
  }

  deleteSetting(key: string): boolean {
    const result = this.db.prepare(`DELETE FROM settings WHERE key = ?`).run(key);
    return Number(result.changes) > 0;
  }

  // --- Audit Log ---

  recordAudit(entry: Omit<AuditEntry, "id" | "ts"> & { ts?: number }): void {
    const ts = entry.ts ?? this.nowSeconds();
    try {
      this.db
        .prepare(
          `INSERT INTO audit_log (ts, principal_id, principal_kind, action, target, detail)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ts,
          entry.principalId ?? null,
          entry.principalKind ?? null,
          entry.action,
          entry.target ?? null,
          entry.detail ?? null,
        );
      // Keep the audit table bounded.
      const countRow = this.db.prepare(`SELECT COUNT(*) AS c FROM audit_log`).get();
      const count = countRow ? asNumber(countRow.c) : 0;
      if (count > AUDIT_LOG_MAX_ROWS + 500) {
        this.db
          .prepare(
            `DELETE FROM audit_log WHERE id NOT IN (
               SELECT id FROM audit_log ORDER BY id DESC LIMIT ?
             )`,
          )
          .run(AUDIT_LOG_MAX_ROWS);
      }
    } catch {
      // Audit logging must never crash request handling.
    }
  }

  listAudit(limit = 50): AuditEntry[] {
    const clamped = Math.max(1, Math.min(1000, Math.floor(limit)));
    const rows = this.db
      .prepare(`SELECT * FROM audit_log ORDER BY id DESC LIMIT ?`)
      .all(clamped);
    return rows.map((row) => ({
      id: asNumber(row.id),
      ts: asNumber(row.ts),
      principalId: asNullableString(row.principal_id),
      principalKind: asNullableString(row.principal_kind),
      action: asString(row.action),
      target: asNullableString(row.target),
      detail: asNullableString(row.detail),
    }));
  }

  hasActiveCredentials(): boolean {
    const now = this.nowSeconds();
    const tokenRow = this.db
      .prepare(
        `SELECT 1 FROM tokens WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`,
      )
      .get(now);
    if (tokenRow) return true;
    const issuerRow = this.db
      .prepare(`SELECT 1 FROM federated_issuers WHERE enabled = 1 LIMIT 1`)
      .get();
    return issuerRow !== undefined;
  }
}
