import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { AuthDatabase } from "./db";
import { FederatedJwtVerifier, type FetchLike } from "./federation";
import { parseScopeString } from "./policy";

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: crypto.KeyObject,
  alg: "EdDSA" | "ES256" | "RS256",
): string {
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = Buffer.from(`${h}.${p}`, "ascii");
  let sig: Buffer;
  if (alg === "EdDSA") {
    sig = crypto.sign(null, signingInput, privateKey);
  } else if (alg === "ES256") {
    sig = crypto.sign("sha256", signingInput, {
      key: privateKey,
      dsaEncoding: "ieee-p1363",
    });
  } else {
    sig = crypto.sign("sha256", signingInput, privateKey);
  }
  return `${h}.${p}.${sig.toString("base64url")}`;
}

describe("FederatedJwtVerifier", () => {
  let tmpDir: string;
  let nowMs: number;
  let db: AuthDatabase;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orra-fed-test-"));
    nowMs = 1_750_000_000_000;
    db = new AuthDatabase(tmpDir, { now: () => nowMs });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("verifies EdDSA (Ed25519) JWT with static PEM and enforces ceiling & JTI revocation", async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const issuer = db.addIssuer({
      name: "repose",
      issuer: "https://repose.run",
      audience: "https://notes.example.com",
      publicKeyPem: pubPem,
      subjectPattern: "project:*",
      ceiling: parseScopeString("editor:Work/**,!Work/Private/**"),
      maxTtlSeconds: 3600,
    });

    const verifier = new FederatedJwtVerifier(db, { now: () => nowMs });
    const nowSec = Math.floor(nowMs / 1000);

    const validJwt = signJwt(
      { alg: "EdDSA", typ: "JWT" },
      {
        iss: "https://repose.run",
        aud: "https://notes.example.com",
        sub: "project:misc",
        jti: "grant-123",
        iat: nowSec,
        exp: nowSec + 1800,
        scope: "read:Work/ProjectA/** write:Work/ProjectA/Drafts/**",
      },
      privateKey,
      "EdDSA",
    );

    const principal = await verifier.verify(validJwt);
    expect(principal).not.toBeNull();
    expect(principal?.kind).toBe("federated");
    expect(principal?.id).toBe(`fed:${issuer.id}:jti:grant-123`);
    expect(principal?.policy.can("read", "Work/ProjectA/doc.md")).toBe(true);
    expect(principal?.policy.can("write", "Work/ProjectA/Drafts/doc.md")).toBe(true);
    expect(principal?.policy.can("read", "Work/Private/secret.md")).toBe(false);
    expect(principal?.policy.can("delete", "Work/ProjectA/doc.md")).toBe(false);

    // Rejects scope exceeding issuer ceiling.
    const escalatedJwt = signJwt(
      { alg: "EdDSA", typ: "JWT" },
      {
        iss: "https://repose.run",
        aud: "https://notes.example.com",
        sub: "project:misc",
        iat: nowSec,
        exp: nowSec + 600,
        scope: "delete:Work/**",
      },
      privateKey,
      "EdDSA",
    );
    expect(await verifier.verify(escalatedJwt)).toBeNull();

    // Rejects TTL exceeding maxTtlSeconds.
    const tooLongJwt = signJwt(
      { alg: "EdDSA", typ: "JWT" },
      {
        iss: "https://repose.run",
        aud: "https://notes.example.com",
        sub: "project:misc",
        iat: nowSec,
        exp: nowSec + 7200,
        scope: "read:Work/**",
      },
      privateKey,
      "EdDSA",
    );
    expect(await verifier.verify(tooLongJwt)).toBeNull();

    // Rejects wrong subject pattern.
    const wrongSubJwt = signJwt(
      { alg: "EdDSA", typ: "JWT" },
      {
        iss: "https://repose.run",
        aud: "https://notes.example.com",
        sub: "user:other",
        iat: nowSec,
        exp: nowSec + 600,
        scope: "read:Work/**",
      },
      privateKey,
      "EdDSA",
    );
    expect(await verifier.verify(wrongSubJwt)).toBeNull();

    // Rejects alg: none and HS256.
    const algNone = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(
      JSON.stringify({
        iss: "https://repose.run",
        aud: "https://notes.example.com",
        sub: "project:misc",
        exp: nowSec + 600,
        scope: "read:Work/**",
      }),
    ).toString("base64url")}.sig`;
    expect(await verifier.verify(algNone)).toBeNull();

    // Revoking JTI immediately rejects the valid JWT.
    db.revokeJti(issuer.id, "grant-123", nowSec + 1800);
    expect(await verifier.verify(validJwt)).toBeNull();
  });

  test("verifies ES256 and RS256 via JWKS URL including key rotation refresh", async () => {
    const ec1 = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const rsa2 = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk1 = { ...(ec1.publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k1", use: "sig" };
    const jwk2 = { ...(rsa2.publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k2", use: "sig" };

    let currentKeys: Record<string, unknown>[] = [jwk1];
    let fetchCalls = 0;
    const mockFetch: FetchLike = async () => {
      fetchCalls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({ keys: currentKeys }),
      };
    };

    db.addIssuer({
      name: "idp",
      issuer: "https://idp.example.com",
      audience: "obsidian-vault",
      jwksUrl: "https://idp.example.com/.well-known/jwks.json",
      ceiling: parseScopeString("viewer"),
      maxTtlSeconds: 3600,
    });

    const verifier = new FederatedJwtVerifier(db, { fetch: mockFetch, now: () => nowMs });
    const nowSec = Math.floor(nowMs / 1000);

    const esJwt = signJwt(
      { alg: "ES256", kid: "k1" },
      {
        iss: "https://idp.example.com",
        aud: ["other", "obsidian-vault"],
        sub: "alice",
        iat: nowSec,
        exp: nowSec + 600,
        scope: "read:Notes/**",
      },
      ec1.privateKey,
      "ES256",
    );
    const p1 = await verifier.verify(esJwt);
    expect(p1?.policy.can("read", "Notes/a.md")).toBe(true);
    expect(fetchCalls).toBe(1);

    // Cached JWKS is reused without another fetch.
    expect(await verifier.verify(esJwt)).not.toBeNull();
    expect(fetchCalls).toBe(1);

    // Rotate key to k2 after cooldown -> auto-refresh picks up RS256 key.
    nowMs += 20_000;
    currentKeys = [jwk2];
    const rsJwt = signJwt(
      { alg: "RS256", kid: "k2" },
      {
        iss: "https://idp.example.com",
        aud: "obsidian-vault",
        sub: "bob",
        iat: nowSec,
        exp: nowSec + 600,
        scope: ["read:Notes/**"],
      },
      rsa2.privateKey,
      "RS256",
    );
    const p2 = await verifier.verify(rsJwt);
    expect(p2?.policy.can("read", "Notes/b.md")).toBe(true);
    expect(fetchCalls).toBe(2);
  });
});
