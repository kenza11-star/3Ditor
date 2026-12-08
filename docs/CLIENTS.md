# Client compatibility (verified individually)

The server is vendor-neutral: MCP Streamable HTTP (JSON-RPC, stateless, JSON responses), OAuth 2.1 (RFC 9728 protected-resource metadata, RFC 8414 AS metadata, RFC 7591 dynamic client registration, PKCE S256 only, RFC 8707 `resource`, RFC 7009 revocation, refresh rotation), tool annotations, image content blocks. **No AI-provider API key is used anywhere on the server.**

Endpoint for OAuth-capable clients: `https://<your-app>/api/mcp`
Fallback for clients without OAuth: the secret URL from Connect Claude (`/api/mcp/<secret>`). Treat it as a password.
Approval: the client opens `/api/oauth/authorize`; you type the one-time **pairing code** shown in the editor (Connect Claude > Pairing code) and pick per-client permissions.

Tested on 2026-12-08 against a local build of this repo (HTTP on 127.0.0.1, in-memory store, simulated editor unless noted). "Real" = the vendor's own client binary/library was run.

| Client | What was run | Result |
|---|---|---|
| MCP TypeScript SDK client | automated tests: discovery, DCR, PKCE, token, refresh, tool calls | PASS (OAuth + secret URL) |
| MCP Inspector CLI | `tools/list` with OAuth Bearer; `tools/call` returning an image block via secret URL; no credentials | PASS; unauthenticated call is recognised as "auth required" |
| Claude Code (CLI) | `claude mcp add --transport http` + `claude mcp list` health check | secret URL: Connected. OAuth endpoint: "Needs authentication" (correct challenge). Interactive `/mcp` login not exercised |
| Codex (CLI) | `codex mcp add --url` for the OAuth endpoint, browser step auto-approved | PASS: "Successfully logged in", Auth = OAuth. Note: Codex also tries OAuth for the secret URL and shows "Not logged in"; use the OAuth endpoint with Codex |
| Gemini CLI | `gemini mcp add --transport http` + `gemini mcp list` | secret URL: Connected. OAuth endpoint: shows Disconnected before login; OAuth login via `/mcp auth` **not verified** |
| `mcp-remote` stdio bridge (the pattern used by Cursor, Windsurf, Cline, VS Code stdio configs) | full OAuth with auto-approved browser, then initialize, tools/list, tools/call (reached the editor) | PASS |
| Headless Chromium + built editor | real UI: pairing code, OAuth approval, per-client permission, revoke, screenshot, GLB, offline/reconnect | PASS (25 checks, `scripts/e2e-remote.mjs`) |

## Not verified (no way to run them here)
- **Claude Chat / Claude.ai (web, Android) custom connector**: assumed to work via OAuth or the secret URL; not tested. Claude's connector UI has had changing OAuth behaviour; if OAuth fails, use the secret URL.
- **ChatGPT (Developer mode connectors)**: not tested. It expects OAuth or no auth; both are offered. ChatGPT-only "search"/"fetch" tools for deep research are **not** implemented.
- **Cursor, VS Code (Copilot MCP), Windsurf, Cline as GUI apps**: not run. Only the shared underlying mechanisms (SDK client, `mcp-remote`) were. Config shape: `{"url": "https://<app>/api/mcp"}` (Cursor/Windsurf/VS Code), `streamableHttp` type in Cline.
- **Gemini CLI OAuth login** and **Claude Code interactive OAuth login**: only the challenge/discovery side was seen.
- Real HTTPS deployment, Vercel, Upstash, and a phone: not tested.

## Known limits
- Stateless server: no server-initiated notifications or SSE streams; `GET /api/mcp` returns 405. Clients that require a standalone SSE stream may warn but tool calls work.
- One editor session per grant; OAuth grants die when the editor session expires (6 h idle) or is disconnected, so the client must be re-approved.
- Screenshots are returned as base64 PNG (default 640 px); a client that cannot display image blocks only sees the size metadata.
- Concurrency: one writer at a time (15 s lease per client), reads always allowed; `requestId` makes retries idempotent; `expectedRevision` rejects stale edits. This is best-effort optimistic locking, not a transaction.
