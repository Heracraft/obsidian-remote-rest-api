Returns basic details about the server as well as your authentication status.

This is the only API request that does *not* require authentication. An authenticated request additionally receives `certificateInfo`, `apiExtensions` (always empty here), and `state`.

A request that sends an API key still has that key checked: `authenticated` reports whether it was correct, and a wrong one counts towards the failed-authentication throttle like a wrong key anywhere else, so once a source is throttled this route answers `429` to wrong keys too. A request with no key at all is not counted and always answers `200` with `authenticated: false`.

## State

`state` carries observations, by namespace, that a client reads to decide whether to proceed. The server attaches no verdict.

`state.metadataCache` reports when the link index behind a note's `links`, `backlinks`, and `unresolvedLinks` last changed. The server indexes the whole folder before it starts listening, so the index is complete from the first request: `listeningSince` is when the server started, and `lastResolvedAt` and `lastActivityAt` stay `null` until a file changes through the API, the file watcher or a rescan. The `metadataCache` event stream carries the same events as they happen.

The same document is available to MCP clients as the `obsidian://local-rest-api/status` resource.
