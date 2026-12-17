/**
 * Built-in headless CLI (`obsidian-rest`) for managing scoped tokens,
 * federated OIDC/JWKS issuers, public URL configuration, audit logs, and
 * ready-to-paste MCP / curl client snippets.
 *
 * Local mode (default inside container via `docker exec`): opens
 * `DATA_DIR/state.db` directly in SQLite WAL mode with zero credentials.
 *
 * Remote mode (`--url <https://...>` + `--admin-token <tok>` or
 * `OBSIDIAN_ADMIN_URL` / `OBSIDIAN_ADMIN_TOKEN`): calls `/admin/tokens`
 * over HTTP(S).
 */

import fs from "fs";
import path from "path";
import { parseDurationSeconds } from "./auth/adminRouter";
import { AuthDatabase } from "./auth/db";
import { formatPolicySpec, parseScopeString, type PolicySpec } from "./auth/policy";
import {
  CLIENT_FORMATS,
  formatClientSnippet,
  isClientFormat,
  type ClientFormat,
} from "./auth/snippets";
import { DATA_DIR_NAME } from "./config";

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

export function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags.set(key, next);
          i++;
        } else {
          flags.set(key, true);
        }
      }
    } else if (arg === "-h") {
      flags.set("help", true);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function stringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const val = flags.get(key);
  return typeof val === "string" ? val : undefined;
}

function boolFlag(flags: Map<string, string | boolean>, key: string): boolean {
  const val = flags.get(key);
  if (val === true) return true;
  if (typeof val === "string") return ["1", "true", "yes"].includes(val.toLowerCase());
  return false;
}

function resolveDataDir(flags: Map<string, string | boolean>, env: NodeJS.ProcessEnv): string {
  const fromFlag = stringFlag(flags, "data-dir");
  if (fromFlag) return path.resolve(fromFlag);
  if (env.DATA_DIR) return path.resolve(env.DATA_DIR);
  const vaultPath = path.resolve(env.VAULT_PATH ?? "/vault");
  const configDir = env.CONFIG_DIR ?? ".obsidian";
  return path.resolve(path.join(vaultPath, configDir, "plugins", DATA_DIR_NAME));
}

function defaultPublicUrl(
  flags: Map<string, string | boolean>,
  env: NodeJS.ProcessEnv,
  db: AuthDatabase,
): string {
  const explicit = stringFlag(flags, "public-url") ?? env.PUBLIC_URL ?? db.getSetting("public_url");
  if (explicit) return explicit.replace(/\/+$/, "");
  const insecure = ["1", "true", "yes", "on"].includes(
    (env.ENABLE_INSECURE_SERVER ?? "").trim().toLowerCase(),
  );
  const secure = !["0", "false", "no", "off"].includes(
    (env.ENABLE_SECURE_SERVER ?? "true").trim().toLowerCase(),
  );
  if (!secure && insecure) {
    return `http://127.0.0.1:${env.INSECURE_PORT ?? "27123"}`;
  }
  return `https://127.0.0.1:${env.PORT ?? "27124"}`;
}

function formatTimestamp(unixSec: number | null): string {
  if (unixSec === null) return "never";
  return new Date(unixSec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function printHelp(out: (line: string) => void): void {
  out(`obsidian-rest — manage scoped tokens, federated issuers, and client configs

Usage:
  obsidian-rest token create --name <name> --scope <scope> [options]
  obsidian-rest token list [--all] [--json]
  obsidian-rest token revoke <id|name>

  obsidian-rest issuer add --name <name> --issuer <iss> --audience <aud> \\
    (--jwks-url <url> | --public-key-file <path>) --ceiling <scope> [options]
  obsidian-rest issuer list [--json]
  obsidian-rest issuer rm <id|name>
  obsidian-rest issuer revoke-jti --issuer <id|name> --jti <jti> [--ttl <1h>]

  obsidian-rest config get <key>
  obsidian-rest config set <key> <value>
  obsidian-rest config unset <key>

  obsidian-rest audit [--limit <n>] [--json]

Token create options:
  --name <name>          Human-readable label for the token
  --scope <scope>        Scopes, e.g. "viewer", "editor:Work/**", "read:Work/**,write:Inbox/**,!Work/Private/**", "tokens:manage"
  --ceiling <scope>      Max scope ceiling for a tokens:manage issuer token
  --ttl <duration>       Optional expiry: e.g. 30m, 1h, 7d, 30d (omit for non-expiring)
  --client <format>      Output format: ${CLIENT_FORMATS.join(", ")} (default: claude-code)
  --server-name <name>   MCP server name in snippets (default: obsidian)
  --public-url <url>     Override server URL in printed snippets

Remote mode (for token create / list / revoke from a laptop):
  --url <url>            Server base URL (or env OBSIDIAN_ADMIN_URL)
  --admin-token <token>  Bearer token with tokens:manage (or env OBSIDIAN_ADMIN_TOKEN)

Local mode:
  --data-dir <path>      Override DATA_DIR (default: $DATA_DIR or <VAULT_PATH>/.obsidian/plugins/${DATA_DIR_NAME})`);
}

function strOr(val: unknown, fallback = ""): string {
  return typeof val === "string" ? val : fallback;
}

async function runRemote(
  remoteUrl: string,
  adminToken: string,
  positionals: string[],
  flags: Map<string, string | boolean>,
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  const base = remoteUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${adminToken}`,
    "Content-Type": "application/json",
  };
  const [group, cmd, ...rest] = positionals;
  if (group !== "token") {
    err("Remote mode supports only 'token create', 'token list', and 'token revoke'.");
    return 2;
  }

  if (cmd === "create") {
    const name = stringFlag(flags, "name");
    const scope = stringFlag(flags, "scope");
    if (!name || !scope) {
      err("token create requires --name and --scope.");
      return 2;
    }
    const client = stringFlag(flags, "client") ?? "claude-code";
    if (!isClientFormat(client)) {
      err(`Invalid --client '${client}'. Choose one of: ${CLIENT_FORMATS.join(", ")}.`);
      return 2;
    }
    const ttl = stringFlag(flags, "ttl");
    const body: Record<string, unknown> = { name, scope, client };
    if (ttl) body.ttl = ttl;

    const response = await fetch(`${base}/admin/tokens`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const data = (await response.json()) as Record<string, unknown>;
    if (!response.ok) {
      err(strOr(data.message, `HTTP ${response.status}`));
      return 1;
    }
    if (client === "json") {
      out(JSON.stringify(data, null, 2));
    } else if (typeof data.snippet === "string") {
      out(data.snippet);
    } else {
      out(strOr(data.token));
    }
    return 0;
  }

  if (cmd === "list") {
    const all = boolFlag(flags, "all");
    const response = await fetch(`${base}/admin/tokens${all ? "?includeRevoked=1" : ""}`, {
      headers,
    });
    const data = (await response.json()) as { tokens?: Array<Record<string, unknown>>; message?: string };
    if (!response.ok) {
      err(strOr(data.message, `HTTP ${response.status}`));
      return 1;
    }
    if (boolFlag(flags, "json")) {
      out(JSON.stringify(data.tokens ?? [], null, 2));
      return 0;
    }
    const tokens = data.tokens ?? [];
    if (tokens.length === 0) {
      out("No tokens.");
      return 0;
    }
    for (const t of tokens) {
      const status = t.revokedAt ? "revoked" : "active";
      out(
        `${strOr(t.id)}  ${strOr(t.name)}  [${strOr(t.scope)}]  expires=${formatTimestamp(
          typeof t.expiresAt === "number" ? t.expiresAt : null,
        )}  status=${status}`,
      );
    }
    return 0;
  }

  if (cmd === "revoke") {
    const target = rest[0];
    if (!target) {
      err("token revoke requires <id|name>.");
      return 2;
    }
    const response = await fetch(`${base}/admin/tokens/${encodeURIComponent(target)}`, {
      method: "DELETE",
      headers,
    });
    const data = (await response.json()) as Record<string, unknown>;
    if (!response.ok) {
      err(strOr(data.message, `HTTP ${response.status}`));
      return 1;
    }
    out(`Revoked token ${strOr(data.id)} (${strOr(data.name)}).`);
    return 0;
  }

  err(`Unknown token command '${cmd ?? ""}'.`);
  return 2;
}

export async function runCli(
  argv: string[],
  io: {
    env?: NodeJS.ProcessEnv;
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
  } = {},
): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.stdout ?? ((line: string) => console.log(line));
  const err = io.stderr ?? ((line: string) => console.error(line));

  const { positionals, flags } = parseArgv(argv);
  if (boolFlag(flags, "help") || positionals.length === 0) {
    printHelp(out);
    return 0;
  }

  const remoteUrl = stringFlag(flags, "url") ?? env.OBSIDIAN_ADMIN_URL;
  const adminToken = stringFlag(flags, "admin-token") ?? env.OBSIDIAN_ADMIN_TOKEN;
  if (remoteUrl || adminToken) {
    if (!remoteUrl || !adminToken) {
      err("Remote mode requires both --url (or OBSIDIAN_ADMIN_URL) and --admin-token (or OBSIDIAN_ADMIN_TOKEN).");
      return 2;
    }
    return runRemote(remoteUrl, adminToken, positionals, flags, out, err);
  }

  const dataDir = resolveDataDir(flags, env);
  const db = new AuthDatabase(dataDir);
  try {
    const [group, cmd, ...rest] = positionals;

    if (group === "token") {
      if (cmd === "create") {
        const name = stringFlag(flags, "name");
        const scopeRaw = stringFlag(flags, "scope");
        if (!name || !scopeRaw) {
          err("token create requires --name and --scope.");
          return 2;
        }
        let policy: PolicySpec;
        try {
          policy = parseScopeString(scopeRaw);
        } catch (error) {
          err((error as Error).message);
          return 2;
        }
        const ceilingRaw = stringFlag(flags, "ceiling");
        let ceiling: PolicySpec | undefined;
        if (ceilingRaw) {
          try {
            ceiling = parseScopeString(ceilingRaw);
          } catch (error) {
            err(`Invalid --ceiling: ${(error as Error).message}`);
            return 2;
          }
        }
        const ttlRaw = stringFlag(flags, "ttl");
        let ttlSeconds: number | null = null;
        if (ttlRaw) {
          const parsed = parseDurationSeconds(ttlRaw);
          if (parsed === null) {
            err(`Invalid --ttl '${ttlRaw}'. Use e.g. 30m, 1h, 7d, 30d, or seconds.`);
            return 2;
          }
          ttlSeconds = parsed;
        }

        const clientRaw = stringFlag(flags, "client") ?? "claude-code";
        if (!isClientFormat(clientRaw)) {
          err(`Invalid --client '${clientRaw}'. Choose one of: ${CLIENT_FORMATS.join(", ")}.`);
          return 2;
        }
        const client: ClientFormat = clientRaw;

        const created = db.createToken({ name, policy, ceiling, ttlSeconds });
        db.recordAudit({
          principalId: "cli",
          principalKind: "cli",
          action: "token.create",
          target: `tok:${created.record.id}`,
          detail: `${name} [${formatPolicySpec(created.record.policy)}]`,
        });

        const publicUrl = defaultPublicUrl(flags, env, db);
        const serverName = stringFlag(flags, "server-name") ?? "obsidian";
        out(
          formatClientSnippet(client, {
            publicUrl,
            token: created.token,
            record: created.record,
            serverName,
          }),
        );
        return 0;
      }

      if (cmd === "list") {
        const tokens = db.listTokens({ includeRevoked: boolFlag(flags, "all") });
        if (boolFlag(flags, "json")) {
          out(
            JSON.stringify(
              tokens.map((t) => ({
                ...t,
                scope: formatPolicySpec(t.policy),
                ceilingScope: t.ceiling ? formatPolicySpec(t.ceiling) : null,
              })),
              null,
              2,
            ),
          );
          return 0;
        }
        if (tokens.length === 0) {
          out("No tokens.");
          return 0;
        }
        const now = Math.floor(Date.now() / 1000);
        for (const t of tokens) {
          const status =
            t.revokedAt !== null
              ? "revoked"
              : t.expiresAt !== null && t.expiresAt <= now
                ? "expired"
                : "active";
          const ceilingSuffix = t.ceiling ? `  ceiling=[${formatPolicySpec(t.ceiling)}]` : "";
          out(
            `${t.id}  ${t.name}  [${formatPolicySpec(t.policy)}]${ceilingSuffix}  expires=${formatTimestamp(
              t.expiresAt,
            )}  last_used=${formatTimestamp(t.lastUsedAt)}  status=${status}`,
          );
        }
        return 0;
      }

      if (cmd === "revoke") {
        const target = rest[0];
        if (!target) {
          err("token revoke requires <id|name>.");
          return 2;
        }
        const revoked = db.revokeToken(target);
        if (!revoked) {
          err(`Token '${target}' not found.`);
          return 1;
        }
        db.recordAudit({
          principalId: "cli",
          principalKind: "cli",
          action: "token.revoke",
          target: `tok:${revoked.id}`,
          detail: revoked.name,
        });
        out(`Revoked token ${revoked.id} (${revoked.name}).`);
        return 0;
      }

      err(`Unknown token command '${cmd ?? ""}'.`);
      return 2;
    }

    if (group === "issuer") {
      if (cmd === "add") {
        const name = stringFlag(flags, "name");
        const issuer = stringFlag(flags, "issuer");
        const audience = stringFlag(flags, "audience");
        const ceilingRaw = stringFlag(flags, "ceiling");
        const jwksUrl = stringFlag(flags, "jwks-url");
        const publicKeyFile = stringFlag(flags, "public-key-file");
        const publicKeyInline = stringFlag(flags, "public-key");
        if (!name || !issuer || !audience || !ceilingRaw) {
          err("issuer add requires --name, --issuer, --audience, and --ceiling.");
          return 2;
        }
        let publicKeyPem = publicKeyInline;
        if (publicKeyFile) {
          publicKeyPem = fs.readFileSync(publicKeyFile, "utf8");
        }
        if (!jwksUrl && !publicKeyPem) {
          err("issuer add requires --jwks-url or --public-key-file.");
          return 2;
        }
        const ceiling = parseScopeString(ceilingRaw);
        const maxTtlRaw = stringFlag(flags, "max-ttl");
        const maxTtlSeconds = maxTtlRaw ? parseDurationSeconds(maxTtlRaw) ?? undefined : 3600;
        const record = db.addIssuer({
          name,
          issuer,
          audience,
          jwksUrl,
          publicKeyPem,
          subjectPattern: stringFlag(flags, "subject") ?? "*",
          scopeClaim: stringFlag(flags, "scope-claim") ?? "scope",
          ceiling,
          maxTtlSeconds,
        });
        db.recordAudit({
          principalId: "cli",
          principalKind: "cli",
          action: "issuer.add",
          target: `issuer:${record.id}`,
          detail: `${record.name} (${record.issuer}) ceiling=[${formatPolicySpec(record.ceiling)}]`,
        });
        out(
          `Added federated issuer ${record.id} (${record.name}): iss=${record.issuer} aud=${record.audience} ceiling=[${formatPolicySpec(record.ceiling)}] max_ttl=${record.maxTtlSeconds}s`,
        );
        return 0;
      }

      if (cmd === "list") {
        const issuers = db.listIssuers();
        if (boolFlag(flags, "json")) {
          out(
            JSON.stringify(
              issuers.map((i) => ({ ...i, ceilingScope: formatPolicySpec(i.ceiling) })),
              null,
              2,
            ),
          );
          return 0;
        }
        if (issuers.length === 0) {
          out("No federated issuers.");
          return 0;
        }
        for (const i of issuers) {
          const source = i.jwksUrl ? `jwks=${i.jwksUrl}` : "static-key";
          out(
            `${i.id}  ${i.name}  iss=${i.issuer}  aud=${i.audience}  sub=${i.subjectPattern}  ${source}  ceiling=[${formatPolicySpec(
              i.ceiling,
            )}]  max_ttl=${i.maxTtlSeconds}s  enabled=${i.enabled}`,
          );
        }
        return 0;
      }

      if (cmd === "rm") {
        const target = rest[0];
        if (!target) {
          err("issuer rm requires <id|name>.");
          return 2;
        }
        const removed = db.removeIssuer(target);
        if (!removed) {
          err(`Issuer '${target}' not found.`);
          return 1;
        }
        db.recordAudit({
          principalId: "cli",
          principalKind: "cli",
          action: "issuer.rm",
          target: `issuer:${removed.id}`,
          detail: removed.name,
        });
        out(`Removed federated issuer ${removed.id} (${removed.name}).`);
        return 0;
      }

      if (cmd === "revoke-jti") {
        const issuerRef = stringFlag(flags, "issuer");
        const jti = stringFlag(flags, "jti");
        if (!issuerRef || !jti) {
          err("issuer revoke-jti requires --issuer and --jti.");
          return 2;
        }
        const issuer = db.getIssuer(issuerRef);
        if (!issuer) {
          err(`Issuer '${issuerRef}' not found.`);
          return 1;
        }
        const ttlRaw = stringFlag(flags, "ttl");
        const ttlSeconds = (ttlRaw ? parseDurationSeconds(ttlRaw) : null) ?? issuer.maxTtlSeconds;
        const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
        db.revokeJti(issuer.id, jti, exp);
        db.recordAudit({
          principalId: "cli",
          principalKind: "cli",
          action: "jti.revoke",
          target: `fed:${issuer.id}:jti:${jti}`,
          detail: issuer.name,
        });
        out(`Revoked JTI '${jti}' for issuer ${issuer.name} until ${formatTimestamp(exp)}.`);
        return 0;
      }

      err(`Unknown issuer command '${cmd ?? ""}'.`);
      return 2;
    }

    if (group === "config") {
      const normalizeKey = (k: string): string => k.replace(/-/g, "_");
      if (cmd === "get") {
        const key = rest[0];
        if (!key) {
          err("config get requires <key>.");
          return 2;
        }
        const value = db.getSetting(normalizeKey(key));
        if (value === null) {
          err(`Setting '${key}' is not set.`);
          return 1;
        }
        out(value);
        return 0;
      }
      if (cmd === "set") {
        const [key, value] = rest;
        if (!key || value === undefined) {
          err("config set requires <key> <value>.");
          return 2;
        }
        const normalizedKey = normalizeKey(key);
        if (normalizedKey === "public_url" && !/^https?:\/\/[^/\s]+/i.test(value)) {
          err("public-url must start with http:// or https://.");
          return 2;
        }
        const cleaned = normalizedKey === "public_url" ? value.replace(/\/+$/, "") : value;
        db.setSetting(normalizedKey, cleaned);
        out(`${key}=${cleaned}`);
        return 0;
      }
      if (cmd === "unset") {
        const key = rest[0];
        if (!key) {
          err("config unset requires <key>.");
          return 2;
        }
        db.deleteSetting(normalizeKey(key));
        out(`Unset ${key}.`);
        return 0;
      }
      err(`Unknown config command '${cmd ?? ""}'.`);
      return 2;
    }

    if (group === "audit") {
      const limitRaw = stringFlag(flags, "limit");
      const limit = limitRaw ? Number(limitRaw) : 50;
      const entries = db.listAudit(Number.isFinite(limit) ? limit : 50);
      if (boolFlag(flags, "json")) {
        out(JSON.stringify(entries, null, 2));
        return 0;
      }
      if (entries.length === 0) {
        out("No audit entries.");
        return 0;
      }
      for (const e of entries) {
        out(
          `${formatTimestamp(e.ts)}  ${e.action}  actor=${e.principalId ?? "-"}  target=${
            e.target ?? "-"
          }  ${e.detail ?? ""}`.trimEnd(),
        );
      }
      return 0;
    }

    err(`Unknown command '${group}'. Run 'obsidian-rest --help'.`);
    return 2;
  } finally {
    db.close();
  }
}

// Run when invoked directly as a script (not when imported by unit tests).
if (require.main === module) {
  runCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
