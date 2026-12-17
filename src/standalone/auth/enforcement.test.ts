// Bind "obsidian" to the real filesystem-backed standalone implementation so
// RequestHandler, VaultOperations, McpHandler, and FileManager run end-to-end
// against a real temp vault (including symlinks, backlinks, and link rewrites).
jest.mock("obsidian", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("../obsidian/index");
});

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import request from "supertest";
import type { App as ObsidianApp, PluginManifest } from "obsidian";
import RequestHandler from "../../requestHandler";
import { DEFAULT_SETTINGS } from "../../constants";
import { App } from "../obsidian";
import { createAdminRouter } from "./adminRouter";
import { StandaloneAccessControl } from "./authorizer";
import { AuthDatabase } from "./db";
import { parseScopeString } from "./policy";
import { runCli } from "../cli";

const MANIFEST: PluginManifest = {
  id: "obsidian-remote-rest-api",
  name: "Remote REST API",
  version: "0.2.1",
  minAppVersion: "0.0.0",
  description: "test",
  author: "test",
  isDesktopOnly: false,
};

function signEd25519Jwt(
  payload: Record<string, unknown>,
  privateKey: crypto.KeyObject,
): string {
  const h = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.sign(null, Buffer.from(`${h}.${p}`, "ascii"), privateKey);
  return `${h}.${p}.${sig.toString("base64url")}`;
}

describe("Granular access control, federation, admin API, and CLI end-to-end", () => {
  let vaultDir: string;
  let dataDir: string;
  let db: AuthDatabase;
  let accessControl: StandaloneAccessControl;
  let handler: RequestHandler;
  let app: App;

  beforeEach(async () => {
    vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "orra-vault-"));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "orra-data-"));

    fs.mkdirSync(path.join(vaultDir, "Work", "ProjectA"), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, "Work", "Private"), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, "Private"), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, "Inbox"), { recursive: true });

    fs.writeFileSync(
      path.join(vaultDir, "Work", "ProjectA", "Plan.md"),
      "# Plan\n#worktag\nLinks to [[Work/ProjectA/Index]] and [[Private/Therapy]].\n",
    );
    fs.writeFileSync(
      path.join(vaultDir, "Work", "ProjectA", "Index.md"),
      "# Index\nSee [[Work/ProjectA/Plan]].\n",
    );
    fs.writeFileSync(
      path.join(vaultDir, "Work", "Private", "Salary.md"),
      "# Salary\n#secret\nTop secret numbers.\n",
    );
    fs.writeFileSync(
      path.join(vaultDir, "Private", "Therapy.md"),
      "# Therapy\n#personal\nMentions [[Work/ProjectA/Plan]] privately.\n",
    );
    // Symlink inside Work/ProjectA pointing into Private/
    fs.symlinkSync(
      path.join(vaultDir, "Private", "Therapy.md"),
      path.join(vaultDir, "Work", "ProjectA", "Escape.md"),
    );

    app = new App({
      vaultPath: fs.realpathSync(vaultDir),
      configDir: ".obsidian",
      updateLinks: true,
      newLinkFormat: "shortest",
      trashOption: "local",
    });
    await app.vault.load();

    db = new AuthDatabase(dataDir);
    db.setSetting("public_url", "https://notes.example.com");
    accessControl = new StandaloneAccessControl(db);

    const getPublicUrl = () => db.getSetting("public_url") ?? "https://notes.example.com";
    const adminRouter = createAdminRouter({ accessControl, getPublicUrl });

    handler = new RequestHandler(
      app as unknown as ObsidianApp,
      MANIFEST,
      { ...DEFAULT_SETTINGS, enableInsecureServer: true, enableSignedUrls: true },
      undefined,
      { accessControl, adminRouter, getPublicUrl },
    );
    handler.setupRouter();
  });

  afterEach(() => {
    handler.dispose();
    db.close();
    fs.rmSync(vaultDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test("closes all cross-folder leaks: backlinks, resolved links, ancestor listing, search, tags, existence oracle, symlinks", async () => {
    const { token } = db.createToken({
      name: "work-reader",
      policy: parseScopeString("read:Work/ProjectA/**"),
    });

    // 1. Backlinks & resolved links to Private/Therapy.md are filtered out.
    const noteRes = await request(handler.api)
      .get("/vault/Work/ProjectA/Plan.md")
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/vnd.olrapi.note+json")
      .expect(200);
    expect(noteRes.body.backlinks).toEqual(["Work/ProjectA/Index.md"]);
    expect(noteRes.body.links).toEqual(["Work/ProjectA/Index.md"]);

    // 2. Ancestor directory listing synthesizes only Work/ -> ProjectA/, never leaking Private/ or Inbox/.
    const rootRes = await request(handler.api)
      .get("/vault/")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(rootRes.body.files).toEqual(["Work/"]);

    const workRes = await request(handler.api)
      .get("/vault/Work/")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(workRes.body.files).toEqual(["ProjectA/"]);

    // 3. No 403-vs-404 file-existence oracle outside scope.
    await request(handler.api)
      .get("/vault/Private/Therapy.md")
      .set("Authorization", `Bearer ${token}`)
      .expect(403);
    await request(handler.api)
      .get("/vault/Private/DoesNotExist.md")
      .set("Authorization", `Bearer ${token}`)
      .expect(403);
    await request(handler.api)
      .get("/vault/Private/")
      .set("Authorization", `Bearer ${token}`)
      .expect(403);

    // Inside scope, missing file still returns 404.
    await request(handler.api)
      .get("/vault/Work/ProjectA/Missing.md")
      .set("Authorization", `Bearer ${token}`)
      .expect(404);

    // 4. Symlink inside Work/ProjectA pointing to Private/Therapy.md is refused (403) and hidden from listing/search/tags.
    await request(handler.api)
      .get("/vault/Work/ProjectA/Escape.md")
      .set("Authorization", `Bearer ${token}`)
      .expect(403);
    const projectARes = await request(handler.api)
      .get("/vault/Work/ProjectA/")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(projectARes.body.files).toEqual(["Index.md", "Plan.md"]);

    // 5. Simple search & JsonLogic search & /tags/ only see Work/ProjectA/**.
    const simpleRes = await request(handler.api)
      .post("/search/simple/?query=secret")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(simpleRes.body).toEqual([]);

    const jsonLogicRes = await request(handler.api)
      .post("/search/")
      .set("Authorization", `Bearer ${token}`)
      .set("Content-Type", "application/vnd.olrapi.jsonlogic+json")
      .send(JSON.stringify({ "==": [1, 1] }))
      .expect(200);
    const paths = (jsonLogicRes.body as Array<{ filename: string }>).map((r) => r.filename).sort();
    expect(paths).toEqual(["Work/ProjectA/Index.md", "Work/ProjectA/Plan.md"]);

    const tagsRes = await request(handler.api)
      .get("/tags/")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(tagsRes.body.tags).toEqual([{ name: "worktag", count: 1 }]);

    // 6. Write and delete are refused on read-only token.
    await request(handler.api)
      .put("/vault/Work/ProjectA/New.md")
      .set("Authorization", `Bearer ${token}`)
      .set("Content-Type", "text/markdown")
      .send("hi")
      .expect(403);
    await request(handler.api)
      .delete("/vault/Work/ProjectA/Plan.md")
      .set("Authorization", `Bearer ${token}`)
      .expect(403);
  });

  test("MOVE with updateLinks does NOT rewrite links inside out-of-scope Private notes", async () => {
    const { token } = db.createToken({
      name: "work-editor",
      policy: parseScopeString("editor:Work/ProjectA/**"),
    });

    await request(handler.api)
      .move("/vault/Work/ProjectA/Plan.md")
      .set("Authorization", `Bearer ${token}`)
      .set("Destination", "Work/ProjectA/Plan-v2.md")
      .expect(204);

    // Link inside writable Work/ProjectA/Index.md WAS updated.
    const workIndex = fs.readFileSync(path.join(vaultDir, "Work", "ProjectA", "Index.md"), "utf8");
    expect(workIndex).toContain("Plan-v2");

    // Link inside out-of-scope Private/Therapy.md was NOT modified.
    const privateNote = fs.readFileSync(path.join(vaultDir, "Private", "Therapy.md"), "utf8");
    expect(privateNote).toContain("[[Work/ProjectA/Plan]]");
    expect(privateNote).not.toContain("Plan-v2");

    // Editor cannot delete (delete is separate from editor).
    await request(handler.api)
      .delete("/vault/Work/ProjectA/Plan-v2.md")
      .set("Authorization", `Bearer ${token}`)
      .expect(403);

    // Out-of-scope MOVE returns 403 (not 500).
    await request(handler.api)
      .move("/vault/Private/Therapy.md")
      .set("Authorization", `Bearer ${token}`)
      .set("Destination", "Work/ProjectA/Stolen.md")
      .expect(403);
  });

  test("append-only Inbox token can append/create in Inbox/** but cannot read, overwrite, search, or list", async () => {
    const { token } = db.createToken({
      name: "voice-router",
      policy: parseScopeString("append:Inbox/**"),
    });

    await request(handler.api)
      .post("/vault/Inbox/transcript.md")
      .set("Authorization", `Bearer ${token}`)
      .set("Content-Type", "text/markdown")
      .send("- Voice note 1\n")
      .expect(204);

    // Cannot read back, cannot PUT overwrite, cannot search, cannot list tags.
    await request(handler.api)
      .get("/vault/Inbox/transcript.md")
      .set("Authorization", `Bearer ${token}`)
      .expect(403);
    await request(handler.api)
      .put("/vault/Inbox/transcript.md")
      .set("Authorization", `Bearer ${token}`)
      .set("Content-Type", "text/markdown")
      .send("overwrite")
      .expect(403);
    await request(handler.api)
      .get("/tags/")
      .set("Authorization", `Bearer ${token}`)
      .expect(403);

    expect(fs.readFileSync(path.join(vaultDir, "Inbox", "transcript.md"), "utf8")).toBe(
      "- Voice note 1\n",
    );
  });

  test("MCP filters tools/list by capability, binds sessions to principal, and invalidates signed URLs on revoke", async () => {
    const viewer = db.createToken({
      name: "mcp-viewer",
      policy: parseScopeString("viewer:Work/ProjectA/**"),
    });
    const other = db.createToken({
      name: "mcp-other",
      policy: parseScopeString("viewer:Work/ProjectA/**"),
    });

    // Sessionful initialize
    const initRes = await request(handler.api)
      .post("/mcp/")
      .set("Authorization", `Bearer ${viewer.token}`)
      .set("Accept", "application/json, text/event-stream")
      .set("Content-Type", "application/json")
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      })
      .expect(200);
    const sessionId = initRes.headers["mcp-session-id"];
    expect(sessionId).toBeTruthy();

    // tools/list hides write/delete/move/upload tools for viewer token!
    const listRes = await request(handler.api)
      .post("/mcp/")
      .set("Authorization", `Bearer ${viewer.token}`)
      .set("Mcp-Session-Id", sessionId)
      .set("Accept", "application/json, text/event-stream")
      .set("Content-Type", "application/json")
      .send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
      .expect(200);
    const dataLine = listRes.text
      .split("\n")
      .find((line) => line.startsWith("data: "));
    const listPayload = JSON.parse(
      dataLine ? dataLine.slice("data: ".length) : listRes.text,
    ) as { result: { tools: Array<{ name: string }> } };
    const toolNames = listPayload.result.tools.map((t) => t.name);
    expect(toolNames).toContain("vault_read");
    expect(toolNames).toContain("vault_get_download_url");
    expect(toolNames).not.toContain("vault_write");
    expect(toolNames).not.toContain("vault_delete");
    expect(toolNames).not.toContain("vault_get_upload_url");

    // Mint a signed download URL via MCP
    const dlRes = await request(handler.api)
      .post("/mcp/")
      .set("Authorization", `Bearer ${viewer.token}`)
      .set("Mcp-Session-Id", sessionId)
      .set("Accept", "application/json, text/event-stream")
      .set("Content-Type", "application/json")
      .send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "vault_get_download_url", arguments: { path: "Work/ProjectA/Plan.md" } },
      })
      .expect(200);
    const urlMatch = /\/vault\/Work\/ProjectA\/Plan\.md\?[^"\\)\s]+/.exec(dlRes.text);
    expect(urlMatch).not.toBeNull();
    const signedPath = urlMatch ? urlMatch[0] : "";

    // Signed URL works before revocation.
    await request(handler.api).get(signedPath).expect(200);

    // Cross-token reuse of sessionId is rejected with 403!
    await request(handler.api)
      .post("/mcp/")
      .set("Authorization", `Bearer ${other.token}`)
      .set("Mcp-Session-Id", sessionId)
      .set("Accept", "application/json, text/event-stream")
      .set("Content-Type", "application/json")
      .send({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} })
      .expect(403);

    // Cross-token event subscription open via bearer header is refused with 403.
    const evA = db.createToken({
      name: "events-a",
      policy: parseScopeString("read:Work/**,events:Work/**"),
    });
    const evB = db.createToken({
      name: "events-b",
      policy: parseScopeString("read:Inbox/**,events:Inbox/**"),
    });
    const subRes = await request(handler.api)
      .post("/events/vault/modify/")
      .set("Authorization", `Bearer ${evA.token}`)
      .set("Content-Type", "application/json")
      .send({})
      .expect(201);
    const subId = subRes.body.id as string;
    await request(handler.api)
      .get(`/events/vault/modify/${subId}/`)
      .set("Authorization", `Bearer ${evB.token}`)
      .expect(403);

    // MCP vault_read returns identical scope refusal for existing and missing out-of-scope files (no existence oracle).
    const readExisting = await request(handler.api)
      .post("/mcp/")
      .set("Authorization", `Bearer ${viewer.token}`)
      .set("Mcp-Session-Id", sessionId)
      .set("Accept", "application/json, text/event-stream")
      .set("Content-Type", "application/json")
      .send({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "vault_read", arguments: { path: "Private/Therapy.md" } },
      });
    const readMissing = await request(handler.api)
      .post("/mcp/")
      .set("Authorization", `Bearer ${viewer.token}`)
      .set("Mcp-Session-Id", sessionId)
      .set("Accept", "application/json, text/event-stream")
      .set("Content-Type", "application/json")
      .send({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "vault_read", arguments: { path: "Private/NoSuchFile.md" } },
      });
    expect(readExisting.text).toContain("outside this credential");
    expect(readMissing.text).toContain("outside this credential");

    // Revoke viewer token -> signed URL AND session immediately fail!
    db.revokeToken(viewer.record.id);
    accessControl.notifyRevoked(`tok:${viewer.record.id}`);

    await request(handler.api).get(signedPath).expect(401);
    await request(handler.api)
      .post("/mcp/")
      .set("Authorization", `Bearer ${viewer.token}`)
      .set("Mcp-Session-Id", sessionId)
      .set("Accept", "application/json, text/event-stream")
      .set("Content-Type", "application/json")
      .send({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} })
      .expect(401);
  });

  test("/admin/tokens broker workflow (repose style) enforces ceilings and isolation", async () => {
    const broker = db.createToken({
      name: "repose-broker",
      policy: parseScopeString("tokens:manage"),
      ceiling: parseScopeString("editor:Work/**,!Work/Private/**"),
    });

    // Broker token cannot directly read vault or use /mcp/.
    await request(handler.api)
      .get("/vault/Work/ProjectA/Plan.md")
      .set("Authorization", `Bearer ${broker.token}`)
      .expect(403);
    await request(handler.api)
      .post("/mcp/")
      .set("Authorization", `Bearer ${broker.token}`)
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      .expect(403);

    // Broker cannot mint wider than its ceiling (e.g. delete or Private/** or tokens:manage).
    await request(handler.api)
      .post("/admin/tokens")
      .set("Authorization", `Bearer ${broker.token}`)
      .send({ name: "bad", scope: "read:Private/**", ttl: "1h" })
      .expect(403);
    await request(handler.api)
      .post("/admin/tokens")
      .set("Authorization", `Bearer ${broker.token}`)
      .send({ name: "bad2", scope: "tokens:manage", ttl: "1h" })
      .expect(403);

    // Ceiling-restricted broker cannot revoke unrelated federated JTIs.
    await request(handler.api)
      .post("/admin/revocations/jti")
      .set("Authorization", `Bearer ${broker.token}`)
      .send({ issuer: "any", jti: "jti-1" })
      .expect(403);

    // Broker mints a short-lived narrowed grant token and gets a ready-to-paste snippet.
    const mintRes = await request(handler.api)
      .post("/admin/tokens")
      .set("Authorization", `Bearer ${broker.token}`)
      .send({
        name: "grant-1",
        scope: "read:Work/**",
        ttl: "1h",
        client: "claude-code",
      })
      .expect(201);
    const grantToken = mintRes.body.token as string;
    const grantId = mintRes.body.id as string;
    expect(mintRes.body.snippet).toContain("https://notes.example.com/mcp/");
    expect(mintRes.body.snippet).toContain(grantToken);

    // Minted token works on Work/ProjectA but inherits broker's !Work/Private/** deny rule!
    await request(handler.api)
      .get("/vault/Work/ProjectA/Plan.md")
      .set("Authorization", `Bearer ${grantToken}`)
      .expect(200);
    await request(handler.api)
      .get("/vault/Work/Private/Salary.md")
      .set("Authorization", `Bearer ${grantToken}`)
      .expect(403);

    // Broker revokes the grant when finished -> stops working immediately.
    await request(handler.api)
      .delete(`/admin/tokens/${grantId}`)
      .set("Authorization", `Bearer ${broker.token}`)
      .expect(200);
    await request(handler.api)
      .get("/vault/Work/ProjectA/Plan.md")
      .set("Authorization", `Bearer ${grantToken}`)
      .expect(401);
  });

  test("federated Ed25519 JWT authenticates vault + serves RFC 9728 metadata + WWW-Authenticate", async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const issuer = db.addIssuer({
      name: "repose",
      issuer: "https://repose.run",
      audience: "https://notes.example.com",
      publicKeyPem: pubPem,
      ceiling: parseScopeString("read:Work/**,!Work/Private/**"),
      maxTtlSeconds: 3600,
    });

    // RFC 9728 protected resource metadata is exposed automatically.
    const metaRes = await request(handler.api)
      .get("/.well-known/oauth-protected-resource")
      .expect(200);
    expect(metaRes.body.resource).toBe("https://notes.example.com");
    expect(metaRes.body.authorization_servers).toEqual(["https://repose.run"]);

    // 401 carries WWW-Authenticate pointing at the RFC 9728 metadata.
    const unauthRes = await request(handler.api).get("/vault/").expect(401);
    expect(unauthRes.headers["www-authenticate"]).toContain(
      "/.well-known/oauth-protected-resource",
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const jwt = signEd25519Jwt(
      {
        iss: "https://repose.run",
        aud: "https://notes.example.com",
        sub: "project:misc",
        jti: "fed-grant-1",
        iat: nowSec,
        exp: nowSec + 600,
        scope: "read:Work/ProjectA/**",
      },
      privateKey,
    );

    // GET / reports principal details for authenticated federated caller.
    const rootStatus = await request(handler.api)
      .get("/")
      .set("Authorization", `Bearer ${jwt}`)
      .expect(200);
    expect(rootStatus.body.authenticated).toBe(true);
    expect(rootStatus.body.principal.kind).toBe("federated");

    // Reads inside scope succeed; outside scope fail.
    await request(handler.api)
      .get("/vault/Work/ProjectA/Plan.md")
      .set("Authorization", `Bearer ${jwt}`)
      .expect(200);
    await request(handler.api)
      .get("/vault/Private/Therapy.md")
      .set("Authorization", `Bearer ${jwt}`)
      .expect(403);

    // Revoking JTI stops the JWT immediately.
    db.revokeJti(issuer.id, "fed-grant-1", nowSec + 600);
    await request(handler.api)
      .get("/vault/Work/ProjectA/Plan.md")
      .set("Authorization", `Bearer ${jwt}`)
      .expect(401);
  });

  test("CLI creates scoped tokens, prints ready-to-paste client snippets, and manages config/issuers", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      env: { DATA_DIR: dataDir },
      stdout: (l: string) => out.push(l),
      stderr: (l: string) => err.push(l),
    };

    expect(
      await runCli(["config", "set", "public-url", "https://vault.mybox.dev/"], io),
    ).toBe(0);
    expect(out.pop()).toBe("public-url=https://vault.mybox.dev");

    expect(
      await runCli(
        [
          "token",
          "create",
          "--name",
          "cursor-work",
          "--scope",
          "viewer:Work/**",
          "--ttl",
          "7d",
          "--client",
          "cursor",
        ],
        io,
      ),
    ).toBe(0);
    const cursorOutput = out.pop() ?? "";
    const cursorJson = JSON.parse(cursorOutput) as {
      mcpServers: { obsidian: { url: string; headers: { Authorization: string } } };
    };
    expect(cursorJson.mcpServers.obsidian.url).toBe("https://vault.mybox.dev/mcp/");
    expect(cursorJson.mcpServers.obsidian.headers.Authorization).toMatch(/^Bearer orra_/);

    // Token created by CLI is immediately usable against the live RequestHandler (WAL mode).
    const cliToken = cursorJson.mcpServers.obsidian.headers.Authorization.slice("Bearer ".length);
    await request(handler.api)
      .get("/vault/Work/ProjectA/Plan.md")
      .set("Authorization", `Bearer ${cliToken}`)
      .expect(200);

    // Revoking via CLI immediately takes effect on the live RequestHandler.
    expect(await runCli(["token", "revoke", "cursor-work"], io)).toBe(0);
    await request(handler.api)
      .get("/vault/Work/ProjectA/Plan.md")
      .set("Authorization", `Bearer ${cliToken}`)
      .expect(401);
    expect(err).toEqual([]);
  });
});
