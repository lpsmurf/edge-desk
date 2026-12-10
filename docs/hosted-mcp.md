# Hosted MCP server: runbook

The hosted server lets anyone add Edge Desk to an AI agent by URL (for example
`https://mcp.edgedesk.hfsp.cloud/mcp`), with no clone or build. It is the same engine as the local stdio
server: same `createServer`, same handlers, with a hosted tool policy, account sign-in and per-user limits.
Spec: [specs/029-hosted-mcp](../specs/029-hosted-mcp/spec.md).

```
Cloudflare (TLS, DDoS, optional WAF rate rule)
   │  cloudflared tunnel (no open ports)
   ▼
127.0.0.1:8787  node apps/mcp/dist/http.js
   ├─ GET  /healthz                                   → 200 ok
   ├─ GET  /.well-known/oauth-protected-resource/mcp  → RFC 9728 metadata (names AuthKit)
   ├─ GET  /.well-known/oauth-authorization-server    → AuthKit's metadata, mirrored
   └─ POST /mcp → Host/Origin check → IP bucket → WorkOS AuthKit token → block list → limits → tools
```

Edge Desk is only the OAuth **resource server**: WorkOS AuthKit runs sign-in and issues tokens. Edge Desk
verifies each token locally (RS256, issuer, audience, expiry) and keeps only the token's `sub` (the WorkOS
user ID). No password, email, prompt, tool input, result, wallet address or IP is stored.

## 1. WorkOS AuthKit setup (owner, once)

1. Create a WorkOS account and an environment for Edge Desk (start with the staging environment; repeat for
   production).
2. **Authentication → AuthKit**: enable AuthKit and pick the sign-in methods (email + Google is enough).
3. **Connect → Configuration** (MCP / OAuth applications):
   - Enable **Client ID Metadata Documents (CIMD)**. It is off by default; ChatGPT, Claude and Codex use it.
   - Enable **Dynamic Client Registration (DCR)** for older clients that still register themselves.
4. **Resource Indicators**: add `https://mcp.edgedesk.hfsp.cloud/mcp` (exactly the value of
   `EDGE_MCP_RESOURCE_URL`) and **set it as the default**, so tokens carry it as `aud` even when a client
   does not send a `resource` parameter.
5. Copy the **AuthKit domain / issuer** (shape `https://<your-subdomain>.authkit.app`). Its metadata is at
   `<issuer>/.well-known/oauth-authorization-server`; its `issuer` field must equal what you set in
   `EDGE_AUTHKIT_ISSUER`, or the server refuses to start.
6. Leave the access token life at its default (5 minutes). It bounds how long a revoked user keeps access (deleting a user's authorization in WorkOS does not invalidate tokens already
   issued). Use the block list below to cut someone off at once.

The issuer and resource URL are public values, not secrets. Edge Desk needs **no WorkOS API key**.

## 2. Settings

All settings are environment variables (keys listed in `.env.example`, defaults shown there). Required:

| Variable | Example | Notes |
|---|---|---|
| `EDGE_MCP_PUBLIC_HOST` | `mcp.edgedesk.hfsp.cloud` | The Host header every request must carry. |
| `EDGE_MCP_RESOURCE_URL` | `https://mcp.edgedesk.hfsp.cloud/mcp` | Defaults to `https://<host>/mcp`. Must match the WorkOS Resource Indicator. |
| `EDGE_AUTHKIT_ISSUER` | `https://<sub>.authkit.app` | From the WorkOS dashboard. |
| `EDGE_MCP_TRUST_CF` | `1` | Only behind Cloudflare: client IP from `CF-Connecting-IP`. |

The server binds to `127.0.0.1` only (port `EDGE_MCP_PORT`, default 8787). It refuses to start when a
required value is missing, when AuthKit's metadata cannot be fetched or names another issuer, or when the
block list file is malformed.

Secrets: the hosted server needs none by default. `WORLD_API_KEY` is used only when World live is switched
on (below); keep it in the host's secret store (systemd credentials or a root-only env file on a server,
Keychain on the Mac mini), never in the repo.

## 3. Data terms switches

| Variable | Default (hosted) | Effect |
|---|---|---|
| `EDGE_HOSTED_WORLD_LIVE` | `0` | `1` registers `list_ideas` / `explain_idea` and lets `prepare_ticket {id}` read ideas, using Edge Desk's `WORLD_API_KEY` for everyone. Keep `0` until World Protocol Foundation gives written permission (Terms §5b: licence "solely for your own use"; §6e: no sublicensing or commercialising without a written agreement). Fixture data is never served on the hosted server. |
| `EDGE_POLYMARKET_ENABLED` | `0` | `0`: sports evaluations return "no reference price: Polymarket reference disabled on this server" and make no Polymarket request. `1`: Polymarket is read live (never stored or logged). |

Switching either on is one env var and a restart. `evaluate_world_market` and its siblings never use Edge
Desk's World key: the agent reads World through World's own MCP (PayBox) and passes the data in.

## 4. Tools on the hosted server

On: `evaluate_world_market`, `suggest_world_quotes`, `prepare_world_order`, `check_world_order`,
`world_book_exposure`, `prepare_ticket` (unsigned Phoenix transaction only), `open_order_in_wallet`,
`ledger_summary` (calibration ledger shipped with the deploy; the paper ledger is "not available on the
hosted server").

Off: `record_world_fill` (never: it writes the operator's paper ledger), `list_ideas` and `explain_idea`
(unless World live is on). Every description gains "This is a shared public server; never paste a key or
seed phrase."

**Kill switch:** `EDGE_MCP_DISABLED_TOOLS=prepare_ticket,world_book_exposure` removes tools from
`tools/list` at the next restart, without new code. A new tool added to `server.ts` is off on the hosted
server until it has an entry in `apps/mcp/src/tool-policy.ts`.

Evaluation and ticket IDs are random per call on the hosted server (the input hash is still returned as
`inputHash`), and each user has their own stores (50 evaluations, 20 tickets): no user can read, use or
evict another's.

## 5. Limits

| Limit | Default | Variable |
|---|---|---|
| Pre-auth requests per IP | 60/min | `EDGE_MCP_IP_PER_MIN` |
| Tool calls per user | 30/min, burst 10 | `EDGE_MCP_USER_PER_MIN`, `EDGE_MCP_USER_BURST` |
| `prepare_ticket`, `world_book_exposure` per user | 6/min | `EDGE_MCP_USER_HEAVY_PER_MIN` |
| Tool calls per user per UTC day | 500 | `EDGE_MCP_USER_DAILY_CAP` |
| In-flight requests | 4 per user (429), 64 overall (503) | `EDGE_MCP_USER_MAX_IN_FLIGHT`, `EDGE_MCP_GLOBAL_MAX_IN_FLIGHT` |
| Per tool across all users | 120/min, burst 30 | `EDGE_MCP_GLOBAL_TOOL_PER_MIN`, `EDGE_MCP_GLOBAL_TOOL_BURST` |
| Request body | 512 KiB (413) | `EDGE_MCP_MAX_BODY_BYTES` |
| Tool call deadline | 20 s | `EDGE_MCP_TOOL_DEADLINE_MS` |
| Node request / headers timeout | 30 s / 10 s | fixed |

Tool-level refusals are `isError` results: `rate limited: <which limit>, resets at <time>`. Phoenix reads are
shared through a 2 s cache; every number keeps its own source and read time.

## 6. Usage record, block list, admin CLI

- Usage: per user, per UTC day, per tool: calls, errors, rate-limited. Flushed every 60 s and on SIGTERM to
  `EDGE_MCP_USAGE_DIR` (default `data/hosted-usage/<YYYY-MM-DD>.json`, gitignored), atomically. Loaded at
  start so daily caps survive a restart. Files older than `EDGE_MCP_USAGE_RETENTION_DAYS` (90) are deleted at
  start.
- Block list: `EDGE_MCP_BLOCKLIST_FILE` (default `data/hosted-blocklist.json`), a JSON array of WorkOS user
  IDs, re-read within 10 s of a change. Blocked users get `403` before any tool runs.
- Admin CLI (same env):

```bash
node apps/mcp/dist/admin.js usage --days 7 --top 20   # users by calls, with limit hits
node apps/mcp/dist/admin.js block user_01H...         # takes effect within 10 s
node apps/mcp/dist/admin.js unblock user_01H...
node apps/mcp/dist/admin.js blocked
```

To see who a user ID is, look it up in the WorkOS dashboard (**Users**). Deletion requests (privacy notice at
`/privacy`, contact info@hfsp.xyz): remove the user's lines from the usage files (or wait for the 90-day
retention) and delete the user in WorkOS.

## 7. Logs

One JSON line per request on stderr: time, method, path (known paths only), status, duration, tool names,
and `client` = HMAC(random daily key, IP) truncated to 12 hex characters. Never a body, argument, result,
header, token, wallet address or IP. Errors log their message only.

## 8. Run, deploy, roll back

Build: `pnpm install --frozen-lockfile && pnpm build`. Run: `node apps/mcp/dist/http.js`.
Examples in [deploy/hosted-mcp/](../deploy/hosted-mcp/): a systemd unit, a Dockerfile and a `cloudflared`
config. No deploy, DNS or server change is part of spec 029; the host is still an open owner decision.

Check after a deploy:

```bash
curl -s https://mcp.edgedesk.hfsp.cloud/healthz                                   # ok
curl -si -X POST https://mcp.edgedesk.hfsp.cloud/mcp | grep -i www-authenticate   # resource_metadata=...
curl -s https://mcp.edgedesk.hfsp.cloud/.well-known/oauth-protected-resource/mcp  # names the issuer
npx @modelcontextprotocol/inspector                                               # Streamable HTTP, sign in, tools/list
```

Roll back: stop the unit (or container) and start the previous build; stores are in memory and the usage
files are forward compatible. To take the service offline without a deploy, stop the tunnel
(`systemctl stop cloudflared`) or set `EDGE_MCP_DISABLED_TOOLS` to every tool name and restart.

Web app: set `NEXT_PUBLIC_EDGE_MCP_URL=https://mcp.edgedesk.hfsp.cloud/mcp` at build time to show the
Connect tab's "By URL" option; leave it empty until the server is live.
