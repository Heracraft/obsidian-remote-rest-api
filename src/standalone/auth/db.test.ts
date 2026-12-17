import fs from "fs";
import os from "os";
import path from "path";
import { AuthDatabase, OPAQUE_TOKEN_PREFIX } from "./db";
import { parseScopeString } from "./policy";

describe("AuthDatabase (SQLite WAL)", () => {
  let tmpDir: string;
  let nowMs: number;
  let db: AuthDatabase;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orra-db-test-"));
    nowMs = 1_750_000_000_000;
    db = new AuthDatabase(tmpDir, { now: () => nowMs });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("creates, verifies, lists, expires, and revokes hashed opaque tokens", () => {
    const created = db.createToken({
      name: "claude-work",
      policy: parseScopeString("read:Work/**"),
      ttlSeconds: 3600,
    });
    expect(created.token.startsWith(OPAQUE_TOKEN_PREFIX)).toBe(true);

    // Plaintext secret is never stored verbatim in the SQLite file.
    const secretPart = created.token.split("_").slice(2).join("_");
    const rawDb = fs.readFileSync(db.dbPath);
    expect(rawDb.includes(Buffer.from(secretPart, "utf8"))).toBe(false);

    // Valid token verifies and compiles policy.
    const verified = db.verifyOpaqueToken(created.token);
    expect(verified).not.toBeNull();
    expect(verified?.record.name).toBe("claude-work");
    expect(verified?.compiledPolicy.can("read", "Work/plan.md")).toBe(true);
    expect(verified?.compiledPolicy.can("write", "Work/plan.md")).toBe(false);

    // Wrong secret fails.
    expect(db.verifyOpaqueToken(`${created.token}x`)).toBeNull();

    // Concurrent connection (simulating docker exec CLI) sees live WAL revocation immediately.
    const cliDb = new AuthDatabase(tmpDir, { now: () => nowMs });
    try {
      expect(cliDb.revokeToken(created.record.id)).not.toBeNull();
    } finally {
      cliDb.close();
    }
    expect(db.isTokenActive(created.record.id)).toBe(false);
    expect(db.verifyOpaqueToken(created.token)).toBeNull();

    // Expiring token stops working after TTL.
    const shortLived = db.createToken({
      name: "ephemeral",
      policy: parseScopeString("viewer"),
      ttlSeconds: 60,
    });
    expect(db.verifyOpaqueToken(shortLived.token)).not.toBeNull();
    nowMs += 61_000;
    expect(db.verifyOpaqueToken(shortLived.token)).toBeNull();
    expect(db.isTokenActive(shortLived.record.id)).toBe(false);
  });

  test("stores federated issuers, JTI revocations, settings, and audit logs", () => {
    const issuer = db.addIssuer({
      name: "repose",
      issuer: "https://repose.run",
      audience: "https://notes.example.com",
      jwksUrl: "https://repose.run/.well-known/jwks.json",
      ceiling: parseScopeString("editor:Work/**"),
      maxTtlSeconds: 1800,
    });
    expect(db.listIssuers()).toHaveLength(1);
    expect(db.getIssuer("repose")?.id).toBe(issuer.id);

    expect(db.isJtiRevoked(issuer.id, "jti-1")).toBe(false);
    db.revokeJti(issuer.id, "jti-1", Math.floor(nowMs / 1000) + 300);
    expect(db.isJtiRevoked(issuer.id, "jti-1")).toBe(true);

    db.setSetting("public_url", "https://notes.example.com");
    expect(db.getSetting("public_url")).toBe("https://notes.example.com");
    expect(db.deleteSetting("public_url")).toBe(true);
    expect(db.getSetting("public_url")).toBeNull();

    db.recordAudit({
      principalId: "cli",
      principalKind: "cli",
      action: "issuer.add",
      target: issuer.id,
      detail: "added",
    });
    expect(db.listAudit(10)).toHaveLength(1);

    expect(db.removeIssuer("repose")?.id).toBe(issuer.id);
    expect(db.listIssuers()).toHaveLength(0);
    expect(db.isJtiRevoked(issuer.id, "jti-1")).toBe(false);
  });
});
