# Status

One line for each claim, progress report or stop. The newest line is at the
bottom. Format:

`YYYY-MM-DD | <task> | <who: session, worktree, branch> | claimed|progress|done|blocked | <note>`

A line has at most 600 characters. Put details in the commit message and
point to it. An agent adds a claim line before it starts, and a stop line
with what is done and what is not. Git merges this file with the union
driver, so lines from parallel branches do not conflict.
2026-10-31 | upstream-catchup | claude 8883effd, obsidian-remote-rest-api-upstream-catchup, upstream-catchup | claimed | Merge obsidian-local-rest-api 5.5.2 (from 5.3.1+3) and judge each new feature for the standalone server
2026-10-31 | upstream-catchup | claude 8883effd, obsidian-remote-rest-api-upstream-catchup, upstream-catchup | done | Merged upstream 5.5.2 (73675f2): conditional writes, search limits, auth throttle, GET / state kept; /active/ and extension-state setting dropped. npm test 1387/1387, typecheck and lint clean, integration 312/312 on npm start and on the container. Not done: no version bump (conductor).
2026-10-31 | fix-lockfile-registry | claude 8883effd (conductor), obsidian-remote-rest-api-fix-lockfile-registry, fix-lockfile-registry | claimed | Lockfile from Release 0.2.0 names the repose npm cache and obsidian 1.14.4; the image build and two unit tests fail
2026-12-17 | upstream-5.6.0 | agy 373287d4, obsidian-remote-rest-api-upstream-5.6.0, upstream-5.6.0 | claimed | Merge upstream obsidian-local-rest-api 5.6.0 (GHSA-h363-vqpq-479g path traversal fix, constant-time API key check, port conflict reporting)
2026-12-17 | upstream-5.6.0 | agy 373287d4, obsidian-remote-rest-api-upstream-5.6.0, upstream-5.6.0 | done | Merged upstream 5.6.0 (5aeca57): '..' path segment rejection (40021) and constant-time key check kept; plugin i18n, main.ts, /active/ tests dropped. npm test 1435/1435, typecheck/lint/build/build-docs clean, integration 317/317 green.
2026-12-17 | granular-auth | agy 373287d4, obsidian-remote-rest-api-granular-auth, granular-auth | claimed | Add SQLite-backed granular scoped tokens, federated JWKS/JWT credentials, /admin/tokens API, built-in CLI with MCP snippet generator, and secret-free Obsidian Sync container
2026-12-17 | granular-auth | agy 373287d4, obsidian-remote-rest-api-granular-auth, granular-auth | done | Added SQLite WAL policy engine, federated JWKS/JWT verifier + RFC 9728 metadata, /admin/tokens API, obsidian-rest CLI with MCP snippets, and sync/ secret-free container (4c107b4, 085998e, eeb0066). npm test 1459/1459, lint/typecheck/build/build-docs clean, Docker container integration 317/317 + secret-free CLI/WAL E2E + sync image smoke test all passed. Not done: no version bump, push, or release tag (awaiting owner).
