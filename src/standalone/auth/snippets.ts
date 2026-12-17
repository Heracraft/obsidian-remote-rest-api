import type { TokenRecord } from "./db";
import { formatPolicySpec } from "./policy";

export const CLIENT_FORMATS = [
  "claude-code",
  "mcp-json",
  "cursor",
  "claude-desktop",
  "curl",
  "token-only",
  "json",
] as const;

export type ClientFormat = (typeof CLIENT_FORMATS)[number];

export function isClientFormat(value: string): value is ClientFormat {
  return (CLIENT_FORMATS as readonly string[]).includes(value);
}

export interface SnippetContext {
  publicUrl: string;
  token: string;
  record: TokenRecord;
  serverName?: string;
}

function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9_./:@-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function formatClientSnippet(format: ClientFormat, ctx: SnippetContext): string {
  const baseUrl = ctx.publicUrl.replace(/\/+$/, "");
  const mcpUrl = `${baseUrl}/mcp/`;
  const serverName = ctx.serverName || "obsidian";

  switch (format) {
    case "token-only":
      return ctx.token;

    case "claude-code":
      return [
        `claude mcp add --transport http ${shellQuote(serverName)} ${shellQuote(mcpUrl)} \\`,
        `  --header ${shellQuote(`Authorization: Bearer ${ctx.token}`)}`,
      ].join("\n");

    case "mcp-json":
      return JSON.stringify(
        {
          mcpServers: {
            [serverName]: {
              type: "http",
              url: mcpUrl,
              headers: {
                Authorization: `Bearer ${ctx.token}`,
              },
            },
          },
        },
        null,
        2,
      );

    case "cursor":
      return JSON.stringify(
        {
          mcpServers: {
            [serverName]: {
              url: mcpUrl,
              headers: {
                Authorization: `Bearer ${ctx.token}`,
              },
            },
          },
        },
        null,
        2,
      );

    case "claude-desktop":
      return JSON.stringify(
        {
          mcpServers: {
            [serverName]: {
              command: "npx",
              args: [
                "mcp-remote@latest",
                mcpUrl,
                "--header",
                `Authorization: Bearer ${ctx.token}`,
              ],
            },
          },
        },
        null,
        2,
      );

    case "curl":
      return `curl -H ${shellQuote(`Authorization: Bearer ${ctx.token}`)} ${shellQuote(`${baseUrl}/vault/`)}`;

    case "json":
      return JSON.stringify(
        {
          id: ctx.record.id,
          name: ctx.record.name,
          token: ctx.token,
          scope: formatPolicySpec(ctx.record.policy),
          expiresAt: ctx.record.expiresAt,
          mcpUrl,
          restUrl: baseUrl,
        },
        null,
        2,
      );
  }
}
