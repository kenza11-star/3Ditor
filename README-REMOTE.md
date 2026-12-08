# Mesh Editor: Universal Remote MCP (Claude, ChatGPT, Codex, Gemini CLI, Cursor, VS Code, Windsurf, Cline)

Mesh Editor (Apache-2.0, upstream: peer2p/mesheditor) with a hosted Remote MCP connector so Claude Chat can model in your browser.
Upstream license (`LICENSE`) and README are unchanged.

## How it works
Claude -> HTTPS `/api/mcp/<secret>` (Streamable HTTP) -> Upstash Redis queue -> editor long-polls `/api/relay/*` -> runs the tool locally -> result returns to Claude.
The editor tab must stay open in the foreground. Nothing runs on a server except the relay.

## Deploy (free tier)
1. Push this folder to GitHub.
2. Vercel: New Project, import the repo. `vercel.json` already sets the build command and output.
3. Vercel Marketplace: add **Upstash Redis** (free). It injects `KV_REST_API_URL` and `KV_REST_API_TOKEN` (or set `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`, see `.env.example`).
4. Redeploy. Open `https://<your-app>.vercel.app` in Chrome on Android (optional: Add to Home screen).

Do not set `MESHEDITOR_ALLOW_MEMORY_STORE` on Vercel (it is for local tests only; state would not be shared between instances).

## Any MCP client (OAuth 2.1)
Endpoint: `https://<your-app>.vercel.app/api/mcp`. Add it as a remote/HTTP MCP server in your client. When the client opens the approval page, enter the **pairing code** from Tools > Connect Claude > Pairing code and choose that client's permissions (delete is off by default). Each client appears in the panel with its own permission toggles and a Revoke button.
No AI-provider API key is needed on the server. See `docs/CLIENTS.md` for what was verified per client and what was not.

Concurrency: one writer at a time (others get `CONFLICT` with the holder's name), reads always allowed, optional `requestId` (idempotent retries) and `expectedRevision` (stale-edit detection) on `mesheditor_call_tool` / `mesheditor_batch`.

## Connect Claude (secret URL fallback)
1. In the editor: Tools menu > **Connect Claude** > **Pair this editor**. Wait for **Connected (verified)**.
2. Tap **Copy**.
3. Claude: Settings > Connectors > Add custom connector. Paste the URL. Leave OAuth fields empty (the URL itself is the secret).
4. Ask Claude, for example: "Use Mesh Editor to build a red chess pawn, take a screenshot and fix any problems".

Security notes:
- The URL is a password. Anyone with it can edit that session. **Re-pair** to rotate it; **Disconnect** invalidates it immediately.
- Sessions expire after 6 hours of inactivity.
- Arbitrary JS execution tools are blocked remotely. Delete is **off** by default; toggle permissions in the panel.
- **Emergency stop** blocks all editing commands (read-only inspection still works).
- Pairing is rate-limited to 10 per minute per IP.

## MCP tools
`mesheditor_status`, `_get_scene_info`, `_screenshot`, `_list_tools`, `_call_tool`, `_batch` (up to 25 steps, one undo step), `_undo`, `_redo`, `_set_camera`, `_animate`, `_export` (GLB validated; OBJ; GLTF saved to device).
`_call_tool` reaches the 50+ existing modeling tools (primitives, facet/extrude, subdivision, CSG booleans, sculpt, PBR materials, UV, rigging, text, terrain, ...). Note: `modeler_create_material` only creates; apply with `modeler_apply_material`.

## Local checks
```
npm ci
npm run test:remote      # server, OAuth, permissions, concurrency + editor round trip tests
node scripts/compat-harness.mjs inspector claude gemini codex mcp-remote   # real third-party clients (install them in /tmp/clis first, see docs/CLIENTS.md)
npm run build            # needs ~3.5 GB heap: NODE_OPTIONS=--max-old-space-size=4096
node scripts/e2e-remote.mjs   # headless Chromium acceptance run (set CHROMIUM_PATH if needed)
```

## Tested vs. not tested
Tested (automated): MCP initialize/discovery, bad token, offline editor, batch, undo/redo, duplicate results, expiry, timeouts, permissions, emergency stop, rate limit, real object creation, material, viewport screenshot, animation, valid GLB export and download, offline/reconnect, disconnect revocation, plus the existing 29 integration test files.
Also tested: adaptive-resolution policy, GLB autosave + restore (unit/integration, NullEngine), universal OAuth flow with the MCP SDK, Inspector, Codex, `mcp-remote`; Claude Code and Gemini CLI connect via secret URL (docs/CLIENTS.md has the per-client table).
Not tested: ChatGPT, Claude.ai web connector, Cursor/VS Code/Windsurf/Cline GUIs, Gemini and Claude Code interactive OAuth login, real Android device (POCO C71), real Vercel + Upstash deployment, GLTF/OBJ export through a client, and the adaptive resolution / autosave on real low-end hardware.
Not implemented: low-poly preview mode, texture-quality setting, Prisma3D-style UI redesign (only the Connect Claude panel was added; the existing UI is unchanged).

## Mobile helpers (always on)
- Adaptive render resolution: drops the canvas resolution after sustained < 24 fps and restores it at >= 52 fps.
- Autosave: GLB snapshot in IndexedDB 6 s after edits and when the tab is hidden; on next start with an empty scene you are asked to recover. GLB keeps geometry, PBR materials, hierarchy and animations, but not editor-only data.
