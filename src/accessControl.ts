import { AsyncLocalStorage } from "async_hooks";

export type VaultCapability =
  | "read"
  | "append"
  | "write"
  | "move"
  | "delete"
  | "delete:permanent"
  | "events"
  | "config-dir"
  | "tokens:manage";

/**
 * Thrown when an authenticated caller attempts an operation outside the
 * capabilities or path scope granted to its credential.
 */
export class AccessDeniedError extends Error {
  constructor(
    message: string,
    readonly capability: VaultCapability,
    readonly targetPath?: string,
  ) {
    super(message);
    this.name = "AccessDeniedError";
  }
}

export interface AccessPolicy {
  /** Whether the caller may perform `capability` on `vaultPath` (and its
   *  resolved on-disk vault-relative path, when known). */
  can(
    capability: VaultCapability,
    vaultPath: string,
    realVaultPath?: string | null,
  ): boolean;

  /** Whether the caller holds `capability` on at least one path (or globally
   *  for path-less capabilities like `tokens:manage`). */
  canAny(capability: VaultCapability): boolean;

  /** Whether the caller may list `dirPath` ("" for vault root). True when
   *  `read` applies inside `dirPath` or to a descendant path under `dirPath`. */
  canListDirectory(dirPath: string): boolean;

  /** True when the policy allows unrestricted vault access (legacy API key
   *  or an explicit full-vault policy without deny rules). */
  isFullAccess(): boolean;

  /** Human-readable summary of granted scopes (for GET / and audit logs). */
  describe(): string;
}

export interface AuthenticatedPrincipal {
  readonly id: string;
  readonly name: string;
  readonly kind: "token" | "federated" | "legacy";
  readonly policy: AccessPolicy;
  readonly ceiling?: AccessPolicy;
  readonly ceilingSpec?: unknown;
  readonly expiresAt?: number;
  readonly issuerId?: string;
}

export interface AccessControl {
  /** Resolve a raw bearer credential (without the "Bearer " prefix) to a
   *  principal, or null when the credential is unknown, invalid, expired, or
   *  revoked. */
  authenticate(bearerToken: string): Promise<AuthenticatedPrincipal | null>;

  /** Whether a previously authenticated principal is still active (not
   *  revoked and not expired). Used by long-lived MCP sessions, SSE streams,
   *  and signed URLs. */
  isPrincipalActive(principalId: string, expiresAt?: number): boolean;

  /** Optional RFC 9728 OAuth 2.0 Protected Resource Metadata payload when
   *  federated issuers are configured. */
  protectedResourceMetadata?(publicUrl: string): Record<string, unknown> | null;

  /** Subscribe to in-process principal revocations so active MCP sessions and
   *  SSE streams close immediately. */
  onPrincipalRevoked?(listener: (principalId: string) => void): () => void;

  /** Record a security-relevant event in the audit log (best effort). */
  recordAudit?(entry: {
    principalId?: string;
    principalKind?: string;
    action: string;
    target?: string;
    detail?: string;
  }): void;
}

export const ALLOW_ALL_POLICY: AccessPolicy = {
  can: () => true,
  canAny: () => true,
  canListDirectory: () => true,
  isFullAccess: () => true,
  describe: () => "full",
};

const activePrincipalStorage = new AsyncLocalStorage<AuthenticatedPrincipal>();

export function runWithPrincipal<T>(
  principal: AuthenticatedPrincipal | undefined,
  fn: () => T,
): T {
  if (!principal) return fn();
  return activePrincipalStorage.run(principal, fn);
}

export function getActivePrincipal(): AuthenticatedPrincipal | undefined {
  return activePrincipalStorage.getStore();
}

export function getActivePolicy(): AccessPolicy {
  return activePrincipalStorage.getStore()?.policy ?? ALLOW_ALL_POLICY;
}
