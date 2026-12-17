import type { AccessPolicy, VaultCapability } from "../../accessControl";

export interface ScopeRule {
  capability: VaultCapability;
  /** Normalized vault-relative glob (e.g. "**", "Work/**", "Notes/*.md").
   *  For path-less capabilities (`tokens:manage`), stored as "*". */
  path: string;
}

export interface PolicySpec {
  allow: ScopeRule[];
  deny?: string[];
}

export class PolicyParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyParseError";
  }
}

export class PolicyCeilingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyCeilingError";
  }
}

const VALID_CAPABILITIES = new Set<VaultCapability>([
  "read",
  "append",
  "write",
  "move",
  "delete",
  "delete:permanent",
  "events",
  "config-dir",
  "tokens:manage",
]);

const PRESETS: Record<string, VaultCapability[]> = {
  viewer: ["read"],
  editor: ["read", "write", "move"],
  full: ["read", "append", "write", "move", "delete", "delete:permanent", "events"],
};

const FULL_VAULT_CAPS: VaultCapability[] = [
  "read",
  "append",
  "write",
  "move",
  "delete",
  "delete:permanent",
  "events",
];

/** Normalize a vault-relative path or glob pattern for policy matching. */
export function normalizePolicyPath(raw: string, isPattern: boolean): string {
  if (raw.includes("\0")) {
    throw new PolicyParseError("Scope path must not contain NUL bytes.");
  }
  const slashed = raw.replace(/\\/g, "/");
  const hadTrailingSlash = slashed.endsWith("/") && slashed.length > 1;
  const trimmed = slashed.replace(/^\/+/, "").replace(/\/+$/, "");
  if (trimmed === "" || trimmed === ".") {
    return isPattern ? "**" : "";
  }
  const segments = trimmed.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.some((s) => s === "..")) {
    throw new PolicyParseError(`Scope path must not contain '..': '${raw}'.`);
  }
  const joined = segments.join("/");
  if (isPattern && hadTrailingSlash && !joined.endsWith("/**") && joined !== "**") {
    return `${joined}/**`;
  }
  return joined;
}

/** Match a single path segment against a segment glob containing `*` and `?`.
 *  Iterative two-pointer algorithm: guaranteed O(n*m), zero ReDoS risk. */
function matchSegment(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p;
      matchIdx = t;
      p++;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx++;
      t = matchIdx;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Match a normalized vault-relative path against a normalized glob pattern.
 *  `**` matches zero or more whole segments; `*` matches within one segment. */
export function matchVaultGlob(rawPattern: string, rawPath: string): boolean {
  let pattern: string;
  let target: string;
  try {
    pattern = normalizePolicyPath(rawPattern, true);
    target = normalizePolicyPath(rawPath, false);
  } catch {
    return false;
  }
  if (pattern === "**") return true;
  if (target === "") return false;

  const pSegs = pattern.split("/");
  const tSegs = target.split("/");

  // Dynamic programming over segment arrays (bounded by MAX_VAULT_PATH_SEGMENTS).
  const memo = new Map<number, boolean>();
  const stride = tSegs.length + 1;

  const match = (pi: number, ti: number): boolean => {
    const key = pi * stride + ti;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let result: boolean;
    if (pi === pSegs.length && ti === tSegs.length) {
      result = true;
    } else if (pi === pSegs.length) {
      result = false;
    } else if (pSegs[pi] === "**") {
      // A trailing `/**` (as in `Work/**`) requires at least one segment inside
      // that directory so `Work/**` does not match a file literally named `Work`.
      // An interior `/**/` (as in `Work/**/a.md`) may match zero segments.
      const isTrailingAfterPrefix = pi === pSegs.length - 1 && pi > 0;
      if (isTrailingAfterPrefix) {
        result = ti < tSegs.length;
      } else {
        result = match(pi + 1, ti) || (ti < tSegs.length && match(pi, ti + 1));
      }
    } else if (ti === tSegs.length) {
      result = false;
    } else {
      result = matchSegment(pSegs[pi], tSegs[ti]) && match(pi + 1, ti + 1);
    }
    memo.set(key, result);
    return result;
  };

  return match(0, 0);
}

/** Whether `pattern` could match any file inside `dirPath` (where "" is root). */
function patternCouldMatchUnderDir(rawPattern: string, rawDir: string): boolean {
  const pattern = normalizePolicyPath(rawPattern, true);
  const dir = normalizePolicyPath(rawDir, false);
  if (pattern === "**") return true;
  if (dir === "") return true;

  const pSegs = pattern.split("/");
  const dSegs = dir.split("/");

  // Walk dir segments against pattern segments:
  // - If we hit `**` in pattern at or before dir ends, it can match inside dir.
  // - If pattern runs out before dir ends, pattern cannot reach inside dir.
  // - If all dir segments match a prefix of pattern (with remaining pattern segments),
  //   then pattern targets a descendant inside dir.
  const memo = new Map<number, boolean>();
  const stride = dSegs.length + 1;

  const canReach = (pi: number, di: number): boolean => {
    const key = pi * stride + di;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let result: boolean;
    if (di === dSegs.length) {
      // We matched the entire directory prefix; can pattern match at least one child?
      // A pattern with remaining segments (or ending in `**`) can match inside `dir`.
      result = pi < pSegs.length;
    } else if (pi === pSegs.length) {
      result = false;
    } else if (pSegs[pi] === "**") {
      // `**` can match the rest of dir AND anything under it.
      result = true;
    } else {
      result = matchSegment(pSegs[pi], dSegs[di]) && canReach(pi + 1, di + 1);
    }
    memo.set(key, result);
    return result;
  };

  return canReach(0, 0);
}

/** Whether a deny pattern blocks EVERY possible file inside `dirPath`. */
function denyCoversWholeDir(rawDeny: string, rawDir: string): boolean {
  const deny = normalizePolicyPath(rawDeny, true);
  const dir = normalizePolicyPath(rawDir, false);
  if (deny === "**") return true;
  if (dir === "") return false;
  if (!deny.endsWith("/**")) return false;
  const denyPrefix = deny.slice(0, -3);
  if (denyPrefix === dir) return true;
  return matchVaultGlob(deny, `${dir}/__probe__`);
}

/** Sound containment check: returns true only when every path matched by `child`
 *  is guaranteed to also be matched by `parent`. */
export function patternIsSubsetOf(rawChild: string, rawParent: string): boolean {
  const child = normalizePolicyPath(rawChild, true);
  const parent = normalizePolicyPath(rawParent, true);

  if (parent === "**") return true;
  if (child === parent) return true;
  if (child === "**") return false;

  // If child has no wildcards at all, it is a single concrete path: check directly.
  if (!child.includes("*") && !child.includes("?")) {
    return matchVaultGlob(parent, child);
  }

  // If parent ends with `/**`, check whether child starts with the same prefix.
  if (parent.endsWith("/**")) {
    const parentBase = parent.slice(0, -3);
    const parentSegs = parentBase.split("/");
    const childSegs = child.split("/");
    if (childSegs.length <= parentSegs.length) return false;
    for (let i = 0; i < parentSegs.length; i++) {
      if (childSegs[i] === "**") return false;
      if (parentSegs[i] !== childSegs[i]) {
        // Parent segment has wildcards? Only allow exact or concrete match.
        if (childSegs[i].includes("*") || childSegs[i].includes("?")) return false;
        if (!matchSegment(parentSegs[i], childSegs[i])) return false;
      }
    }
    return true;
  }

  // Exact segment-by-segment check when lengths match and child is at least as specific.
  const pSegs = parent.split("/");
  const cSegs = child.split("/");
  if (pSegs.length !== cSegs.length) return false;
  for (let i = 0; i < pSegs.length; i++) {
    if (pSegs[i] === cSegs[i]) continue;
    if (pSegs[i] === "**" || pSegs[i] === "*") continue;
    if (cSegs[i].includes("*") || cSegs[i].includes("?")) return false;
    if (!matchSegment(pSegs[i], cSegs[i])) return false;
  }
  return true;
}

/** Parse a comma- or whitespace-separated scope string into a normalized PolicySpec.
 *
 *  Examples:
 *    - "viewer"
 *    - "viewer:Work/**"
 *    - "read:Work/**,write:Work/Drafts/**,!Work/Private/**"
 *    - "append:Inbox/**"
 *    - "tokens:manage"
 */
export function parseScopeString(input: string): PolicySpec {
  const parts = input
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) {
    throw new PolicyParseError("Scope string must not be empty.");
  }

  const allow: ScopeRule[] = [];
  const deny: string[] = [];

  for (const part of parts) {
    if (part.startsWith("!")) {
      const rawDeny = part.slice(1);
      if (!rawDeny) {
        throw new PolicyParseError("Deny rule '!' must name a path pattern.");
      }
      deny.push(normalizePolicyPath(rawDeny, true));
      continue;
    }

    // Handle multi-colon capability names first (`delete:permanent`, `tokens:manage`).
    let capabilityToken: string;
    let rawPath: string | undefined;

    if (part === "tokens:manage") {
      capabilityToken = "tokens:manage";
    } else if (part.startsWith("tokens:manage:")) {
      throw new PolicyParseError("tokens:manage does not take a path; use a ceiling instead.");
    } else if (part === "delete:permanent") {
      capabilityToken = "delete:permanent";
    } else if (part.startsWith("delete:permanent:")) {
      capabilityToken = "delete:permanent";
      rawPath = part.slice("delete:permanent:".length);
    } else {
      const colonIdx = part.indexOf(":");
      if (colonIdx === -1) {
        capabilityToken = part;
      } else {
        capabilityToken = part.slice(0, colonIdx);
        rawPath = part.slice(colonIdx + 1);
      }
    }

    if (capabilityToken in PRESETS) {
      const pathPattern = rawPath === undefined ? "**" : normalizePolicyPath(rawPath, true);
      for (const cap of PRESETS[capabilityToken]) {
        allow.push({ capability: cap, path: pathPattern });
      }
      continue;
    }

    if (!VALID_CAPABILITIES.has(capabilityToken as VaultCapability)) {
      throw new PolicyParseError(
        `Unknown capability '${capabilityToken}'. Valid capabilities: viewer, editor, full, read, append, write, move, delete, delete:permanent, events, config-dir, tokens:manage.`,
      );
    }

    const cap = capabilityToken as VaultCapability;
    if (cap === "tokens:manage") {
      allow.push({ capability: "tokens:manage", path: "*" });
    } else {
      const pathPattern = rawPath === undefined ? "**" : normalizePolicyPath(rawPath, true);
      allow.push({ capability: cap, path: pathPattern });
    }
  }

  if (allow.length === 0) {
    throw new PolicyParseError("Scope must include at least one allow rule.");
  }

  return normalizePolicySpec({ allow, deny: deny.length > 0 ? deny : undefined });
}

/** Validate and canonicalize a PolicySpec (e.g. from JSON API body or SQLite). */
export function normalizePolicySpec(spec: PolicySpec): PolicySpec {
  if (!spec || !Array.isArray(spec.allow) || spec.allow.length === 0) {
    throw new PolicyParseError("Policy must include at least one allow rule.");
  }
  const seenAllow = new Set<string>();
  const allow: ScopeRule[] = [];
  for (const rule of spec.allow) {
    if (!rule || !VALID_CAPABILITIES.has(rule.capability)) {
      throw new PolicyParseError(`Invalid capability in policy: '${String(rule?.capability)}'.`);
    }
    const normalizedPath =
      rule.capability === "tokens:manage"
        ? "*"
        : normalizePolicyPath(rule.path ?? "**", true);
    const key = `${rule.capability}:${normalizedPath}`;
    if (!seenAllow.has(key)) {
      seenAllow.add(key);
      allow.push({ capability: rule.capability, path: normalizedPath });
    }
  }

  const seenDeny = new Set<string>();
  const deny: string[] = [];
  for (const rawDeny of spec.deny ?? []) {
    const normalized = normalizePolicyPath(rawDeny, true);
    if (!seenDeny.has(normalized)) {
      seenDeny.add(normalized);
      deny.push(normalized);
    }
  }

  return deny.length > 0 ? { allow, deny } : { allow };
}

/** Format a PolicySpec back into canonical shorthand string form. */
export function formatPolicySpec(spec: PolicySpec): string {
  const parts: string[] = spec.allow.map((rule) =>
    rule.capability === "tokens:manage"
      ? "tokens:manage"
      : `${rule.capability}:${rule.path}`,
  );
  for (const d of spec.deny ?? []) {
    parts.push(`!${d}`);
  }
  return parts.join(",");
}

function capabilitySatisfiedBy(
  requested: VaultCapability,
  granted: VaultCapability,
): boolean {
  if (requested === granted) return true;
  if (requested === "append" && granted === "write") return true;
  if (requested === "delete" && granted === "delete:permanent") return true;
  return false;
}

/** Verify that `requested` stays strictly within `ceiling` and inherit all
 *  of `ceiling`'s deny rules into the returned effective policy. */
export function enforcePolicyCeiling(
  requested: PolicySpec,
  ceiling: PolicySpec,
): PolicySpec {
  const req = normalizePolicySpec(requested);
  const ceil = normalizePolicySpec(ceiling);

  for (const rule of req.allow) {
    if (rule.capability === "tokens:manage") {
      throw new PolicyCeilingError("Minted or federated credentials cannot hold 'tokens:manage'.");
    }
    const covered = ceil.allow.some(
      (cRule) =>
        capabilitySatisfiedBy(rule.capability, cRule.capability) &&
        patternIsSubsetOf(rule.path, cRule.path),
    );
    if (!covered) {
      throw new PolicyCeilingError(
        `Requested scope '${rule.capability}:${rule.path}' exceeds issuer ceiling (${formatPolicySpec(ceil)}).`,
      );
    }
  }

  const mergedDeny = [...(req.deny ?? []), ...(ceil.deny ?? [])];
  return normalizePolicySpec({
    allow: req.allow,
    deny: mergedDeny.length > 0 ? mergedDeny : undefined,
  });
}

export class CompiledPolicy implements AccessPolicy {
  readonly spec: PolicySpec;
  private readonly allowRules: readonly ScopeRule[];
  private readonly denyPatterns: readonly string[];

  constructor(spec: PolicySpec) {
    this.spec = normalizePolicySpec(spec);
    this.allowRules = this.spec.allow;
    this.denyPatterns = this.spec.deny ?? [];
  }

  private matchesAllow(capability: VaultCapability, normalizedPath: string): boolean {
    if (capability === "tokens:manage") {
      return this.allowRules.some((r) => r.capability === "tokens:manage");
    }
    return this.allowRules.some(
      (r) =>
        capabilitySatisfiedBy(capability, r.capability) &&
        matchVaultGlob(r.path, normalizedPath),
    );
  }

  private matchesDeny(normalizedPath: string): boolean {
    return this.denyPatterns.some((pattern) => matchVaultGlob(pattern, normalizedPath));
  }

  can(
    capability: VaultCapability,
    vaultPath: string,
    realVaultPath?: string | null,
  ): boolean {
    if (capability === "tokens:manage") {
      return this.matchesAllow("tokens:manage", "*");
    }

    let logical: string;
    try {
      logical = normalizePolicyPath(vaultPath, false);
    } catch {
      return false;
    }

    if (this.matchesDeny(logical)) return false;
    if (!this.matchesAllow(capability, logical)) return false;

    // Symlink escape protection: when realVaultPath is supplied, `null` means
    // the symlink resolved outside the vault root (refuse for scoped policies),
    // and any vault-relative realpath must ALSO satisfy allow and not deny.
    if (realVaultPath === null) {
      return this.isFullAccess();
    }
    if (realVaultPath !== undefined) {
      let real: string;
      try {
        real = normalizePolicyPath(realVaultPath, false);
      } catch {
        return false;
      }
      if (real !== logical) {
        if (this.matchesDeny(real)) return false;
        if (!this.matchesAllow(capability, real)) return false;
      }
    }

    return true;
  }

  canAny(capability: VaultCapability): boolean {
    return this.allowRules.some((r) => capabilitySatisfiedBy(capability, r.capability));
  }

  canListDirectory(dirPath: string): boolean {
    let normalizedDir: string;
    try {
      normalizedDir = normalizePolicyPath(dirPath, false);
    } catch {
      return false;
    }
    if (!this.canAny("read")) return false;
    if (
      normalizedDir !== "" &&
      this.denyPatterns.some((d) => denyCoversWholeDir(d, normalizedDir))
    ) {
      return false;
    }
    return this.allowRules.some(
      (r) =>
        capabilitySatisfiedBy("read", r.capability) &&
        patternCouldMatchUnderDir(r.path, normalizedDir),
    );
  }

  isFullAccess(): boolean {
    if (this.denyPatterns.length > 0) return false;
    return FULL_VAULT_CAPS.every((cap) =>
      this.allowRules.some(
        (r) => capabilitySatisfiedBy(cap, r.capability) && r.path === "**",
      ),
    );
  }

  describe(): string {
    return formatPolicySpec(this.spec);
  }
}

export const FULL_POLICY_SPEC: PolicySpec = parseScopeString("full");
export const FULL_POLICY = new CompiledPolicy(FULL_POLICY_SPEC);
