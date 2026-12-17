import crypto from "crypto";
import type { AuthenticatedPrincipal } from "../../accessControl";
import type { AuthDatabase, FederatedIssuerRecord } from "./db";
import {
  CompiledPolicy,
  enforcePolicyCeiling,
  parseScopeString,
  type PolicySpec,
} from "./policy";

const ALLOWED_ALGS = new Set(["EdDSA", "ES256", "ES384", "RS256"]);
const CLOCK_SKEW_SECONDS = 30;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const JWKS_MIN_REFRESH_INTERVAL_MS = 15 * 1000;
const JWKS_FETCH_TIMEOUT_MS = 5 * 1000;

interface JwkEntry {
  kid?: string;
  kty?: string;
  use?: string;
  alg?: string;
  crv?: string;
  x?: string;
  y?: string;
  n?: string;
  e?: string;
}

interface CachedJwks {
  keys: JwkEntry[];
  fetchedAt: number;
}

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
  typ?: unknown;
}

interface JwtPayload {
  iss?: unknown;
  sub?: unknown;
  aud?: unknown;
  exp?: unknown;
  nbf?: unknown;
  iat?: unknown;
  jti?: unknown;
  [key: string]: unknown;
}

export type FetchLike = (
  input: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const text = Buffer.from(segment, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function matchGlobSimple(pattern: string, text: string): boolean {
  if (pattern === "*") return true;
  let p = 0;
  let t = 0;
  let star = -1;
  let match = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p;
      match = t;
      p++;
    } else if (star !== -1) {
      p = star + 1;
      match++;
      t = match;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

function audienceMatches(audClaim: unknown, expected: string): boolean {
  if (typeof audClaim === "string") return audClaim === expected;
  if (Array.isArray(audClaim)) {
    return audClaim.some((item) => typeof item === "string" && item === expected);
  }
  return false;
}

function parseScopeClaim(value: unknown): PolicySpec | null {
  if (typeof value === "string" && value.trim().length > 0) {
    return parseScopeString(value);
  }
  if (Array.isArray(value) && value.length > 0) {
    const strings = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    if (strings.length === 0) return null;
    return parseScopeString(strings.join(" "));
  }
  return null;
}

function loadStaticPublicKey(pemOrJwk: string): crypto.KeyObject {
  const trimmed = pemOrJwk.trim();
  if (trimmed.startsWith("{")) {
    const jwk = JSON.parse(trimmed) as crypto.JsonWebKey;
    return crypto.createPublicKey({ key: jwk, format: "jwk" });
  }
  return crypto.createPublicKey(trimmed);
}

function jwkMatchesAlg(jwk: JwkEntry, alg: string): boolean {
  if (jwk.use && jwk.use !== "sig") return false;
  if (jwk.alg && jwk.alg !== alg) return false;
  switch (alg) {
    case "EdDSA":
      return jwk.kty === "OKP";
    case "ES256":
      return jwk.kty === "EC" && (!jwk.crv || jwk.crv === "P-256");
    case "ES384":
      return jwk.kty === "EC" && (!jwk.crv || jwk.crv === "P-384");
    case "RS256":
      return jwk.kty === "RSA";
    default:
      return false;
  }
}

function verifySignature(
  alg: string,
  signingInput: Buffer,
  signature: Buffer,
  key: crypto.KeyObject,
): boolean {
  try {
    switch (alg) {
      case "EdDSA":
        return crypto.verify(null, signingInput, key, signature);
      case "ES256":
        return crypto.verify(
          "sha256",
          signingInput,
          { key, dsaEncoding: "ieee-p1363" },
          signature,
        );
      case "ES384":
        return crypto.verify(
          "sha384",
          signingInput,
          { key, dsaEncoding: "ieee-p1363" },
          signature,
        );
      case "RS256":
        return crypto.verify("sha256", signingInput, key, signature);
      default:
        return false;
    }
  } catch {
    return false;
  }
}

/**
 * Verifies short-lived, scope-bearing asymmetric JWTs issued by trusted
 * federated issuers (such as `repose`, an OIDC provider, or CI workload
 * identity). Zero shared secrets are stored in this server: only public keys
 * or JWKS endpoints plus an issuer-level scope ceiling and maximum TTL.
 */
export class FederatedJwtVerifier {
  private readonly jwksCache = new Map<string, CachedJwks>();
  private readonly fetchImpl: FetchLike;
  private readonly nowMs: () => number;

  constructor(
    private readonly db: AuthDatabase,
    options: { fetch?: FetchLike; now?: () => number } = {},
  ) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.nowMs = options.now ?? (() => Date.now());
  }

  /** Fast structural check so non-JWT bearer strings skip parsing work. */
  looksLikeJwt(token: string): boolean {
    const first = token.indexOf(".");
    if (first <= 0) return false;
    const second = token.indexOf(".", first + 1);
    if (second <= first + 1 || second === token.length - 1) return false;
    return token.indexOf(".", second + 1) === -1;
  }

  clearCache(issuerId?: string): void {
    if (issuerId) this.jwksCache.delete(issuerId);
    else this.jwksCache.clear();
  }

  async verify(token: string): Promise<AuthenticatedPrincipal | null> {
    if (!this.looksLikeJwt(token)) return null;

    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;

    const header = decodeBase64UrlJson(headerB64) as JwtHeader | null;
    const payload = decodeBase64UrlJson(payloadB64) as JwtPayload | null;
    if (!header || !payload) return null;

    if (typeof header.alg !== "string" || !ALLOWED_ALGS.has(header.alg)) return null;
    const alg = header.alg;
    const kid = typeof header.kid === "string" ? header.kid : undefined;

    if (typeof payload.iss !== "string" || !payload.iss) return null;
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null;

    const nowSec = Math.floor(this.nowMs() / 1000);
    if (nowSec >= payload.exp + CLOCK_SKEW_SECONDS) return null;
    if (
      payload.nbf !== undefined &&
      (typeof payload.nbf !== "number" || nowSec + CLOCK_SKEW_SECONDS < payload.nbf)
    ) {
      return null;
    }

    const issuers = this.db
      .getEnabledIssuers()
      .filter((entry) => entry.issuer === payload.iss);
    if (issuers.length === 0) return null;

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
    const signature = Buffer.from(sigB64, "base64url");
    if (signature.length === 0) return null;

    for (const issuer of issuers) {
      if (!audienceMatches(payload.aud, issuer.audience)) continue;

      // Enforce maximum lifetime both against `iat` (if supplied) and `now`.
      if (payload.iat !== undefined) {
        if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) continue;
        if (payload.exp - payload.iat > issuer.maxTtlSeconds) continue;
      }
      if (payload.exp - nowSec > issuer.maxTtlSeconds + CLOCK_SKEW_SECONDS) continue;

      const sub = typeof payload.sub === "string" ? payload.sub : "";
      if (!matchGlobSimple(issuer.subjectPattern, sub)) continue;

      const jti = typeof payload.jti === "string" && payload.jti.length > 0 ? payload.jti : undefined;
      if (jti && this.db.isJtiRevoked(issuer.id, jti)) continue;

      let requestedPolicy: PolicySpec | null;
      try {
        requestedPolicy = parseScopeClaim(payload[issuer.scopeClaim]);
      } catch {
        continue;
      }
      if (!requestedPolicy) continue;

      let effectiveSpec: PolicySpec;
      try {
        effectiveSpec = enforcePolicyCeiling(requestedPolicy, issuer.ceiling);
      } catch {
        continue;
      }

      const verified = await this.verifyWithIssuerKeys(issuer, alg, kid, signingInput, signature);
      if (!verified) continue;

      const principalId = jti
        ? `fed:${issuer.id}:jti:${jti}`
        : `fed:${issuer.id}:sub:${sub || "anonymous"}`;

      return {
        id: principalId,
        name: sub ? `${issuer.name} (${sub})` : issuer.name,
        kind: "federated",
        policy: new CompiledPolicy(effectiveSpec),
        expiresAt: Math.floor(payload.exp),
        issuerId: issuer.id,
      };
    }

    return null;
  }

  private async verifyWithIssuerKeys(
    issuer: FederatedIssuerRecord,
    alg: string,
    kid: string | undefined,
    signingInput: Buffer,
    signature: Buffer,
  ): Promise<boolean> {
    if (issuer.publicKeyPem) {
      try {
        const key = loadStaticPublicKey(issuer.publicKeyPem);
        if (verifySignature(alg, signingInput, signature, key)) return true;
      } catch {
        // Fall through to JWKS if also configured.
      }
    }

    if (!issuer.jwksUrl) return false;

    const keys = await this.getJwks(issuer, false);
    if (this.tryKeys(keys, alg, kid, signingInput, signature)) return true;

    // On an unseen `kid` (key rotation), refresh JWKS once if outside cooldown.
    if (kid) {
      const refreshed = await this.getJwks(issuer, true);
      if (this.tryKeys(refreshed, alg, kid, signingInput, signature)) return true;
    }

    return false;
  }

  private tryKeys(
    keys: JwkEntry[],
    alg: string,
    kid: string | undefined,
    signingInput: Buffer,
    signature: Buffer,
  ): boolean {
    const candidates = keys.filter((jwk) => {
      if (!jwkMatchesAlg(jwk, alg)) return false;
      if (kid && jwk.kid && jwk.kid !== kid) return false;
      return true;
    });
    for (const jwk of candidates) {
      try {
        const key = crypto.createPublicKey({
          key: jwk as unknown as crypto.JsonWebKey,
          format: "jwk",
        });
        if (verifySignature(alg, signingInput, signature, key)) return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  private async getJwks(issuer: FederatedIssuerRecord, forceRefresh: boolean): Promise<JwkEntry[]> {
    const now = this.nowMs();
    const cached = this.jwksCache.get(issuer.id);
    if (cached) {
      const age = now - cached.fetchedAt;
      if (!forceRefresh && age < JWKS_CACHE_TTL_MS) return cached.keys;
      if (forceRefresh && age < JWKS_MIN_REFRESH_INTERVAL_MS) return cached.keys;
    }

    if (!issuer.jwksUrl) return [];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), JWKS_FETCH_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(issuer.jwksUrl, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return cached?.keys ?? [];
      const body: unknown = await response.json();
      if (!body || typeof body !== "object" || !Array.isArray((body as { keys?: unknown }).keys)) {
        return cached?.keys ?? [];
      }
      const keys = (body as { keys: unknown[] }).keys.filter(
        (entry): entry is JwkEntry => Boolean(entry) && typeof entry === "object",
      );
      this.jwksCache.set(issuer.id, { keys, fetchedAt: now });
      return keys;
    } catch {
      return cached?.keys ?? [];
    } finally {
      clearTimeout(timer);
    }
  }
}
