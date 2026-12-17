import express from "express";
import type { AuthenticatedPrincipal } from "../../accessControl";
import type { StandaloneAccessControl } from "./authorizer";
import {
  enforcePolicyCeiling,
  formatPolicySpec,
  normalizePolicySpec,
  parseScopeString,
  PolicyCeilingError,
  PolicyParseError,
  type PolicySpec,
} from "./policy";
import { formatClientSnippet, isClientFormat, type ClientFormat } from "./snippets";

export interface AdminRouterOptions {
  accessControl: StandaloneAccessControl;
  authorizationHeaderName?: string;
  /** Resolve the public base URL (env PUBLIC_URL > DB public_url > request Host). */
  getPublicUrl: (req: express.Request) => string;
}

function extractBearer(
  req: express.Request,
  headerName = "Authorization",
): string | null {
  const raw = req.get(headerName);
  if (!raw || !raw.startsWith("Bearer ")) return null;
  const token = raw.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
}

function parsePolicyInput(body: Record<string, unknown>): PolicySpec {
  if (typeof body.scope === "string" && body.scope.trim().length > 0) {
    return parseScopeString(body.scope);
  }
  if (body.policy && typeof body.policy === "object" && !Array.isArray(body.policy)) {
    return normalizePolicySpec(body.policy as PolicySpec);
  }
  throw new PolicyParseError("Provide either 'scope' (string) or 'policy' ({ allow, deny? }).");
}

function parseOptionalTtl(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === "string") {
    const parsed = parseDurationSeconds(value);
    if (parsed !== null) return parsed;
  }
  throw new PolicyParseError("ttlSeconds must be a positive number of seconds (or duration like '1h', '30d').");
}

/** Parse a human duration like '30m', '1h', '7d', '3600' into seconds. */
export function parseDurationSeconds(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return n > 0 ? n : null;
  }
  const match = /^(\d+)([smhdw])$/.exec(trimmed);
  if (!match) return null;
  const amount = Number(match[1]);
  if (amount <= 0) return null;
  const unit: Record<string, number> = {
    s: 1,
    m: 60,
    h: 3600,
    d: 86400,
    w: 7 * 86400,
  };
  return amount * unit[match[2]];
}

/**
 * Headless Token Management & Introspection API (`/admin/*`).
 *
 * Requires a bearer credential holding `tokens:manage` (a manager token minted
 * via CLI or a legacy admin key is NOT automatically `tokens:manage` unless
 * explicitly granted, keeping vault keys separate from token minting).
 *
 * Designed so both the remote CLI and orchestrators like `repose` can mint
 * short-lived, scope-narrowed tokens bounded by the issuer's `ceiling` and
 * revoke them when a grant ends.
 */
export function createAdminRouter(options: AdminRouterOptions): express.Router {
  const router = express.Router();
  const { accessControl, authorizationHeaderName, getPublicUrl } = options;

  router.use(express.json({ limit: "64kb" }));

  // Authenticate & require `tokens:manage` on every /admin/* route.
  router.use((req, res, next) => {
    const bearer = extractBearer(req, authorizationHeaderName);
    if (!bearer) {
      res.status(401).json({
        errorCode: 40101,
        message: "Authorization required. Present a bearer token with tokens:manage.",
      });
      return;
    }
    accessControl
      .authenticate(bearer)
      .then((principal) => {
        if (!principal) {
          res.status(401).json({
            errorCode: 40101,
            message: "Invalid, expired, or revoked bearer token.",
          });
          return;
        }
        if (!principal.policy.canAny("tokens:manage")) {
          accessControl.recordAudit({
            principalId: principal.id,
            principalKind: principal.kind,
            action: "admin.denied",
            target: req.path,
            detail: "missing tokens:manage",
          });
          res.status(403).json({
            errorCode: 40323,
            message: "This credential does not hold the tokens:manage capability.",
          });
          return;
        }
        (req as express.Request & { adminPrincipal?: AuthenticatedPrincipal }).adminPrincipal =
          principal;
        next();
      })
      .catch(next);
  });

  const getPrincipal = (req: express.Request): AuthenticatedPrincipal =>
    (req as express.Request & { adminPrincipal: AuthenticatedPrincipal }).adminPrincipal;

  // POST /admin/tokens — mint a new scoped token bounded by the caller's ceiling.
  router.post("/tokens", (req, res) => {
    const principal = getPrincipal(req);
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<
      string,
      unknown
    >;

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      res.status(400).json({ message: "'name' is required." });
      return;
    }

    let requestedPolicy: PolicySpec;
    let ttlSeconds: number | null;
    try {
      requestedPolicy = parsePolicyInput(body);
      ttlSeconds = parseOptionalTtl(body.ttlSeconds ?? body.ttl);
    } catch (error) {
      res.status(400).json({ message: (error as Error).message });
      return;
    }

    // Minted tokens may never escalate to `tokens:manage`.
    if (requestedPolicy.allow.some((r) => r.capability === "tokens:manage")) {
      res.status(403).json({
        errorCode: 40323,
        message: "Tokens minted over /admin/tokens cannot grant tokens:manage.",
      });
      return;
    }

    let effectivePolicy = requestedPolicy;
    if (principal.ceilingSpec) {
      try {
        effectivePolicy = enforcePolicyCeiling(
          requestedPolicy,
          principal.ceilingSpec as PolicySpec,
        );
      } catch (error) {
        if (error instanceof PolicyCeilingError) {
          res.status(403).json({ errorCode: 40323, message: error.message });
          return;
        }
        throw error;
      }
    }

    // Cap minted token expiry so it never outlives an expiring issuer token.
    if (principal.expiresAt !== undefined) {
      const remaining = Math.max(1, principal.expiresAt - Math.floor(Date.now() / 1000));
      ttlSeconds = ttlSeconds === null ? remaining : Math.min(ttlSeconds, remaining);
    }

    const issuerTokenId = principal.id.startsWith("tok:")
      ? principal.id.slice("tok:".length)
      : null;

    const created = accessControl.db.createToken({
      name,
      policy: effectivePolicy,
      issuerTokenId,
      ttlSeconds,
    });

    accessControl.recordAudit({
      principalId: principal.id,
      principalKind: principal.kind,
      action: "token.create",
      target: `tok:${created.record.id}`,
      detail: `${name} [${formatPolicySpec(effectivePolicy)}]`,
    });

    const publicUrl = getPublicUrl(req);
    const clientFormat: ClientFormat | undefined =
      typeof body.client === "string" && isClientFormat(body.client)
        ? body.client
        : undefined;

    const response: Record<string, unknown> = {
      id: created.record.id,
      name: created.record.name,
      token: created.token,
      scope: formatPolicySpec(created.record.policy),
      policy: created.record.policy,
      createdAt: created.record.createdAt,
      expiresAt: created.record.expiresAt,
      mcpUrl: `${publicUrl.replace(/\/+$/, "")}/mcp/`,
      restUrl: publicUrl.replace(/\/+$/, ""),
    };
    if (clientFormat) {
      response.snippet = formatClientSnippet(clientFormat, {
        publicUrl,
        token: created.token,
        record: created.record,
      });
    }

    res.status(201).json(response);
  });

  // GET /admin/tokens — list tokens (scoped to own children if caller has a ceiling).
  router.get("/tokens", (req, res) => {
    const principal = getPrincipal(req);
    const includeRevoked = req.query.includeRevoked === "true" || req.query.includeRevoked === "1";
    const issuerTokenId =
      principal.ceilingSpec && principal.id.startsWith("tok:")
        ? principal.id.slice("tok:".length)
        : undefined;

    const tokens = accessControl.db.listTokens({ includeRevoked, issuerTokenId });
    res.json({
      tokens: tokens.map((t) => ({
        id: t.id,
        name: t.name,
        scope: formatPolicySpec(t.policy),
        policy: t.policy,
        ceiling: t.ceiling ? formatPolicySpec(t.ceiling) : null,
        issuerTokenId: t.issuerTokenId,
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
        revokedAt: t.revokedAt,
        lastUsedAt: t.lastUsedAt,
      })),
    });
  });

  // DELETE /admin/tokens/:id — revoke a token immediately.
  router.delete("/tokens/:id", (req, res) => {
    const principal = getPrincipal(req);
    const targetId = req.params.id;
    const existing = accessControl.db.getToken(targetId);
    if (!existing) {
      res.status(404).json({ message: `Token '${targetId}' not found.` });
      return;
    }

    // A ceiling-restricted manager can only revoke tokens it minted itself.
    if (principal.ceilingSpec && principal.id.startsWith("tok:")) {
      const callerTokenId = principal.id.slice("tok:".length);
      if (existing.issuerTokenId !== callerTokenId) {
        res.status(403).json({
          errorCode: 40323,
          message: "You may only revoke tokens minted by this credential.",
        });
        return;
      }
    }

    const revoked = accessControl.db.revokeToken(existing.id);
    if (revoked) {
      accessControl.notifyRevoked(`tok:${revoked.id}`);
      accessControl.recordAudit({
        principalId: principal.id,
        principalKind: principal.kind,
        action: "token.revoke",
        target: `tok:${revoked.id}`,
        detail: revoked.name,
      });
    }
    res.json({
      id: existing.id,
      name: existing.name,
      revokedAt: revoked?.revokedAt ?? null,
    });
  });

  // POST /admin/revocations/jti — revoke a federated JWT by issuer + jti before expiry.
  router.post("/revocations/jti", (req, res) => {
    const principal = getPrincipal(req);
    if (principal.ceilingSpec) {
      res.status(403).json({
        errorCode: 40323,
        message: "A ceiling-restricted manager cannot revoke federated JTIs.",
      });
      return;
    }
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<
      string,
      unknown
    >;
    const issuerRef = typeof body.issuer === "string" ? body.issuer.trim() : "";
    const jti = typeof body.jti === "string" ? body.jti.trim() : "";
    const expiresAt =
      typeof body.expiresAt === "number" && Number.isFinite(body.expiresAt)
        ? Math.floor(body.expiresAt)
        : Math.floor(Date.now() / 1000) + 3600;

    if (!issuerRef || !jti) {
      res.status(400).json({ message: "'issuer' (id or name) and 'jti' are required." });
      return;
    }
    const issuer = accessControl.db.getIssuer(issuerRef);
    if (!issuer) {
      res.status(404).json({ message: `Issuer '${issuerRef}' not found.` });
      return;
    }

    accessControl.db.revokeJti(issuer.id, jti, expiresAt);
    accessControl.notifyRevoked(`fed:${issuer.id}:jti:${jti}`);
    accessControl.recordAudit({
      principalId: principal.id,
      principalKind: principal.kind,
      action: "jti.revoke",
      target: `fed:${issuer.id}:jti:${jti}`,
      detail: issuer.name,
    });
    res.status(201).json({ issuerId: issuer.id, jti, expiresAt });
  });

  return router;
}
