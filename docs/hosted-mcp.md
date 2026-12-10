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

1. Create a WorkOS account and use its **Production** environment for the public server (Staging is for
   testing; the steps are the same). Production is read-only until billing is activated in the WorkOS
   dashboard, so do that first. Sign-in methods do not carry over between environments: Google, GitHub,
   Apple and Microsoft in Production each need your own OAuth app; email (password or magic link) needs none.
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

7. **Before launch, check the token type.** Sign in once with a real client (MCP Inspector is enough), copy
   one access token from its request, and decode only the header (the part before the first `.`):
   `echo '<first part>' | base64 -d` (add `=` padding if needed). `typ` must be absent or `at+jwt`, which is
   what Edge Desk accepts (WorkOS documents both). Anything else means every request would get `401`:
   stop and adjust the check before going live. Do not paste the token anywhere else and discard it after.

The issuer and resource URL are public values, not secrets. Edge Desk needs **no WorkOS API key**.

## 2. Settings

All settings are environment variables (keys listed in `.env.example`, defaults shown there). Required:

| Variable | Example | Notes |
|---|---|---|
| `EDGE_MCP_PUBLIC_HOST` | `mcp.edgedesk.hfsp.cloud` | The Host header every request must carry. |
| `EDGE_MCP_RESOURCE_URL` | `https://mcp.edgedesk.hfsp.cloud/mcp` | Defaults to `https://<host>/mcp`. Must match the WorkOS Resource Indicator. |
| `EDGE_AUTHKIT_ISSUER` | `https://proactive-diver-63.authkit.app` | WorkOS **Production** AuthKit domain, live since 2026-12-10 (metadata issuer matches, RS256 JWKS, CIMD and DCR enabled, default Resource Indicator set, email sign-in on). Staging (`https://mystical-beacon-62-staging.authkit.app`) is configured the same way for testing. Changing the issuer signs every user out: their tokens come from the old domain. |
| `EDGE_MCP_TRUST_CF` | `1` | Required behind Cloudflare: client IP from `CF-Connecting-IP`. Behind nginx without the Cloudflare proxy, keep `1` only if nginx overwrites the header with the socket address (`proxy_set_header CF-Connecting-IP $remote_addr;`), so a client cannot choose its own IP. With `0` the server refuses to start unless `EDGE_MCP_ALLOW_DIRECT=1` is also set (a deliberate direct setup, where every client shares the socket IP's bucket). |
| `EDGE_DESK_URL` | `https://edgedesk.hfsp.cloud` | Required, https: the web app `open_order_in_wallet` links point to. |

The server binds to `127.0.0.1` only (port `EDGE_MCP_PORT`, default 8787). It refuses to start when a
required value is missing, when `EDGE_MCP_PROFILE` is set to anything but `hosted` (the HTTP entry never
serves the local tool set), when `EDGE_MCP_DISABLED_TOOLS` names an unknown tool, when AuthKit's metadata
cannot be fetched or names another issuer, or when the block list file is malformed.

Secrets: the hosted server needs none by default. `WORLD_API_KEY` is used only when World live is switched
on (below); keep it in the host's secret store (systemd credentials or a root-only env file on a server,
Keychain on the Mac mini), never in the repo. With World live on and no key, the server refuses to start.

Putting the key on a systemd server (the value never touches a file in the clear or the shell history):

```bash
# on the server, as root; paste the key on stdin, then Ctrl-D
systemd-creds encrypt --name=world-api-key - /etc/edge-desk/world-api-key.cred
chmod 0600 /etc/edge-desk/world-api-key.cred
```

Then uncomment `LoadCredentialEncrypted=world-api-key:/etc/edge-desk/world-api-key.cred` in the unit, set
`EDGE_HOSTED_WORLD_LIVE=1`, `systemctl daemon-reload` and restart. The server reads
`$CREDENTIALS_DIRECTORY/world-api-key` at start when `WORLD_API_KEY` is not set.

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
| One user's share of each per-tool global bucket | 10% (12/min, burst 3) | `EDGE_MCP_USER_GLOBAL_SHARE` |
| World idea calls (`list_ideas`, `explain_idea`) per user per UTC day (World live only; survives restarts) | 20 | `EDGE_MCP_USER_WORLD_DAILY_CAP` |
| Live World scans across all users per UTC day (saved in `<usage dir>/world-scans.json`, so a restart keeps it) | 500 | `EDGE_HOSTED_WORLD_SCANS_PER_DAY` |
| How long one live World scan is shared by every user | 60 s | `EDGE_HOSTED_WORLD_SCAN_TTL_SEC` |

Tool-level refusals are `isError` results: `rate limited: <which limit>, resets at <time>`. The fair share
means a handful of farmed accounts cannot drain `evaluate_world_market` for everyone: four accounts get 12
calls together from the 30-call burst. Phoenix reads are shared through a 2 s cache; every number keeps its
own source and read time. `subscriptions/listen` is refused (the server has no change feeds), so it holds
no slot.

## 5a. Memory budget

| Setting | Default | Variable |
|---|---|---|
| Users with stores in memory | 1000 (least recently active dropped) | `EDGE_MCP_MAX_USERS` |
| Stored evaluations / tickets per user | 50 / 20 | `EDGE_MCP_CLIENT_MAX_EVALUATIONS`, `EDGE_MCP_CLIENT_MAX_TICKETS` |
| Largest stored entry (estimated) | 64 KiB | `EDGE_MCP_MAX_ENTRY_BYTES` |
| All stores together (estimated) | 256 MiB | `EDGE_MCP_RETAINED_BYTES_MAX` |

Sizes are estimated pessimistically as 3 bytes per character of the entry's JSON. A real evaluation is
about 9.6 KB by that estimate: the World parser already caps each string at 200 characters and the whole
input at 200k characters, and only the parsed snapshot (not the raw World output) is kept. Worst case:

- Stores: capped by the shared budget at 256 MiB, whatever the number of users (without it,
  1000 users x (50 + 20) entries x 64 KiB would be about 4.4 GiB). Over the budget, new evaluations and
  tickets are refused with "server memory budget is full"; nothing is evicted from another user.
- Requests in flight: 64 x 512 KiB bodies, a few times that once parsed: about 150 MB transient.
- Per-user bookkeeping (buckets, an empty handlers instance): a few KB x 1000 users.
- Node and the SDK themselves: about 100 MB.

Total well under 600 MB, inside the systemd `MemoryMax=1G`. Expired evaluations (5 min) and tickets are
swept every 60 s on a timer, and users left with nothing stored are dropped from memory. A user's store
is created only when they call a tool; listing tools or connecting creates nothing.

## 6. Usage record, block list, admin CLI

- Usage: per user, per UTC day, per tool: calls, errors, rate-limited. Flushed every 60 s and on SIGTERM to
  `EDGE_MCP_USAGE_DIR` (default `data/hosted-usage/<YYYY-MM-DD>.json`, gitignored), atomically. Loaded at
  start so daily caps survive a restart. Files older than `EDGE_MCP_USAGE_RETENTION_DAYS` (90) are deleted at
  start.
- Block list: `EDGE_MCP_BLOCKLIST_FILE` (default `data/hosted-blocklist.json`), a JSON array of WorkOS user
  IDs, re-read within 10 s of a change. Blocked users get `403` before any tool runs. The list read at
  start seeds the running one, so a malformed edit keeps the last good list (and logs
  `blocklist-reload-failed`). A storage error (permissions, disk) or a file that disappears also keeps the
  last list, and an unreadable file stops a start. To unblock everyone, write an empty list (`[]`) or use
  `unblock`; deleting the file does not unblock anyone.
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
header, token, wallet address or IP. Errors log a fixed category only (`mcp-handler-error`,
`node-adapter-error`, `request-error`, `metadata-refresh-failed`, `blocklist-reload-failed`,
`usage-flush-failed`), never the error message: SDK parse errors quote the request body.

## 8. Run, deploy, roll back

Build: `pnpm install --frozen-lockfile && pnpm build`. Run: `node apps/mcp/dist/http.js`.
Examples in [deploy/hosted-mcp/](../deploy/hosted-mcp/): a systemd unit, a Dockerfile and a `cloudflared`
config.

Current deployment (2026-12-10): a VPS running the systemd unit from a checkout of `main`, behind nginx with
a Let's Encrypt certificate (DNS record not proxied by Cloudflare, no tunnel). nginx forwards to
`127.0.0.1:$EDGE_MCP_PORT`, sets `CF-Connecting-IP` to `$remote_addr`, clears `X-Forwarded-For`, and turns off
proxy buffering so streamed responses are not held back. Settings live in a root-only env file, the World key
in an encrypted systemd credential.

Redeploy from `main`, on the server:

```bash
cd /opt/edge-desk
tar czf /root/edge-desk-build-$(git rev-parse --short HEAD).tgz apps/*/dist packages/*/dist services/*/dist  # rollback copy
git fetch origin main && git checkout -B main origin/main
pnpm install --frozen-lockfile && pnpm build
systemctl restart edge-desk-mcp
```

Check after a deploy:

```bash
curl -s https://mcp.edgedesk.hfsp.cloud/healthz                                   # ok
curl -si -X POST https://mcp.edgedesk.hfsp.cloud/mcp | grep -i www-authenticate   # resource_metadata=...
curl -s https://mcp.edgedesk.hfsp.cloud/.well-known/oauth-protected-resource/mcp  # names the issuer
npx @modelcontextprotocol/inspector                                               # Streamable HTTP, sign in, tools/list
```

Roll back: stop the unit (or container) and start the previous build; stores are in memory and the usage
files are forward compatible. With the build copy above: check out the old commit, unpack the copy in
`/opt/edge-desk`, restart. To take the service offline without a deploy, stop the unit
(`systemctl stop edge-desk-mcp`; with a tunnel, `systemctl stop cloudflared`) or set `EDGE_MCP_DISABLED_TOOLS` to every tool name and restart.

Web app: set `NEXT_PUBLIC_EDGE_MCP_URL=https://mcp.edgedesk.hfsp.cloud/mcp` at build time to show the
Connect tab's "By URL" option; leave it empty until the server is live.
