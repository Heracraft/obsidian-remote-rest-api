import type { AccessControl, AuthenticatedPrincipal } from "../../accessControl";
import { constantTimeEquals } from "../../utils";
import type { AuthDatabase } from "./db";
import { FederatedJwtVerifier, type FetchLike } from "./federation";
import { FULL_POLICY } from "./policy";

export const LEGACY_PRINCIPAL_ID = "legacy:api-key";

export interface AuthorizerOptions {
  /** Optional static legacy API key (from API_KEY or API_KEY_FILE). */
  legacyApiKey?: string;
  fetch?: FetchLike;
  now?: () => number;
}

/**
 * Unified AccessControl implementation for the standalone server:
 *   1. Legacy static API_KEY / API_KEY_FILE (opt-in, full access)
 *   2. SQLite-backed opaque tokens (`orra_<id>_<secret>`)
 *   3. Federated asymmetric JWTs (OIDC / JWKS / Ed25519 / ES256 / RS256)
 */
export class StandaloneAccessControl implements AccessControl {
  readonly db: AuthDatabase;
  readonly federation: FederatedJwtVerifier;
  private readonly legacyApiKey?: string;
  private readonly nowSeconds: () => number;
  private readonly revocationListeners = new Set<(principalId: string) => void>();

  constructor(db: AuthDatabase, options: AuthorizerOptions = {}) {
    this.db = db;
    this.legacyApiKey = options.legacyApiKey?.trim() || undefined;
    this.nowSeconds = () => Math.floor((options.now ? options.now() : Date.now()) / 1000);
    this.federation = new FederatedJwtVerifier(db, {
      fetch: options.fetch,
      now: options.now,
    });
  }

  async authenticate(bearerToken: string): Promise<AuthenticatedPrincipal | null> {
    const trimmed = bearerToken.trim();
    if (!trimmed) return null;

    // 1. Legacy API_KEY / API_KEY_FILE (constant-time).
    if (this.legacyApiKey && constantTimeEquals(trimmed, this.legacyApiKey)) {
      return {
        id: LEGACY_PRINCIPAL_ID,
        name: "legacy-api-key",
        kind: "legacy",
        policy: FULL_POLICY,
      };
    }

    // 2. Opaque SQLite-backed scoped token (`orra_<id>_<secret>`).
    const verifiedToken = this.db.verifyOpaqueToken(trimmed);
    if (verifiedToken) {
      return {
        id: `tok:${verifiedToken.record.id}`,
        name: verifiedToken.record.name,
        kind: "token",
        policy: verifiedToken.compiledPolicy,
        ceiling: verifiedToken.compiledCeiling,
        ceilingSpec: verifiedToken.record.ceiling,
        expiresAt: verifiedToken.record.expiresAt ?? undefined,
      };
    }

    // 3. Federated asymmetric JWT (JWKS / Ed25519 / ES256 / RS256).
    if (this.federation.looksLikeJwt(trimmed)) {
      return this.federation.verify(trimmed);
    }

    return null;
  }

  isPrincipalActive(principalId: string, expiresAt?: number): boolean {
    const now = this.nowSeconds();
    if (expiresAt !== undefined && expiresAt <= now) return false;
    if (principalId === LEGACY_PRINCIPAL_ID) {
      return Boolean(this.legacyApiKey);
    }
    if (principalId.startsWith("tok:")) {
      return this.db.isTokenActive(principalId.slice("tok:".length));
    }
    if (principalId.startsWith("fed:")) {
      const rest = principalId.slice("fed:".length);
      const colonIdx = rest.indexOf(":");
      if (colonIdx <= 0) return false;
      const issuerId = rest.slice(0, colonIdx);
      const issuer = this.db.getIssuer(issuerId);
      if (!issuer || !issuer.enabled) return false;
      const tail = rest.slice(colonIdx + 1);
      if (tail.startsWith("jti:")) {
        const jti = tail.slice("jti:".length);
        if (this.db.isJtiRevoked(issuerId, jti)) return false;
      }
      return true;
    }
    return false;
  }

  notifyRevoked(principalId: string): void {
    for (const listener of this.revocationListeners) {
      try {
        listener(principalId);
      } catch {
        // Listener errors must never block revocation fan-out.
      }
    }
  }

  onPrincipalRevoked(listener: (principalId: string) => void): () => void {
    this.revocationListeners.add(listener);
    return () => {
      this.revocationListeners.delete(listener);
    };
  }

  protectedResourceMetadata(publicUrl: string): Record<string, unknown> | null {
    const issuers = this.db.getEnabledIssuers();
    if (issuers.length === 0) return null;
    const authorizationServers = [...new Set(issuers.map((i) => i.issuer))];
    return {
      resource: publicUrl.replace(/\/+$/, ""),
      authorization_servers: authorizationServers,
      bearer_methods_supported: ["header"],
      scopes_supported: [
        "viewer",
        "editor",
        "full",
        "read",
        "append",
        "write",
        "move",
        "delete",
        "events",
      ],
    };
  }

  recordAudit(entry: {
    principalId?: string;
    principalKind?: string;
    action: string;
    target?: string;
    detail?: string;
  }): void {
    this.db.recordAudit({
      principalId: entry.principalId ?? null,
      principalKind: entry.principalKind ?? null,
      action: entry.action,
      target: entry.target ?? null,
      detail: entry.detail ?? null,
    });
  }
}
