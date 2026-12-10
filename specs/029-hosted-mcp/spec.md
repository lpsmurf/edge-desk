# Feature Specification: Hosted MCP server (add Edge Desk by URL)

**Feature Branch**: `029-hosted-mcp` | **Created**: 2026-12-08 | **Status**: Ready to build — access and terms decided 2026-12-10; host still open (only blocks deploy) | **Depends on**: 018

**Input**: "Host Edge Desk's MCP server so anyone can add it to their AI agent by URL (e.g.
https://mcp.edgedesk.hfsp.cloud) with no clone or build."

## Context (verified 2026-12-08)
- Today the server is stdio only: `apps/mcp/src/index.ts` calls `serveStdio(factory)` from
  `@modelcontextprotocol/server` 2.4.0; 11 tools are registered in `apps/mcp/src/server.ts`.
- The same SDK version ships the Streamable HTTP entry `createMcpHandler(factory, options)`. It serves
  2026-07-28 traffic per request and, by default (`legacy: 'stateless'`), 2025-era clients statelessly from the
  same factory. It is web-standard (`fetch`); Node mounts it with `toNodeHandler` from
  `@modelcontextprotocol/node` (2.1.2, peer `@modelcontextprotocol/server ^2.4.0`). Options include
  `maxRequestBodySize` (default 4 MiB, answered `413`), `responseMode`, `maxSubscriptions`, `keepAliveMs`.
  The entry is "deliberately validation-free": Host/Origin checks must sit in front of it
  (`hostHeaderValidationResponse`, `originValidationResponse`).
  Sources: SDK `docs/serving/http.md` and `docs/migration/support-2026-07-28.md` at v2.4.0; type docs in
  `node_modules/@modelcontextprotocol/server/dist/createMcpHandler-*.d.mts`.
- ChatGPT's "Add custom MCP server" accepts **OAuth**, **No authentication**, or a mix of the two. It has no
  API-key-header option (https://developers.openai.com/api/docs/guides/custom-mcp-server).
- State the server keeps in memory (`apps/mcp/src/handlers.ts`): evaluations (`EVALUATION_MAX_ENTRIES` 500,
  5 min TTL), World tickets (`WORLD_TICKET_MAX_ENTRIES` 200), used evaluations, and ledger duplicate indexes.
  **Evaluation and ticket IDs are hashes of the inputs** (`ev_<sha256[0:16]>`, `wt_<sha256[0:16]>`). That is
  fine for one user on one laptop. On a shared server two strangers evaluating the same market with the same
  inputs would get the same ID and the same "one ticket per evaluation" slot, and a flood of evaluations would
  evict everyone else's.
- Data sources the tools read: Phoenix perp-api (public; rate-limits per IP, see memory note on spec 003),
  Polymarket Gamma/CLOB (public, read live, never stored: spec 016), World REST with `WORLD_API_KEY`
  (`list_ideas` / `explain_idea` live mode only), and Solana RPC (`prepare_ticket` for Phoenix).
  The World tools (`evaluate_world_market` and its siblings) do **not** use Edge Desk's World key: the agent reads
  World through World's own MCP (via PayBox) and passes the raw output in.

## User Scenarios

### US1 — Add Edge Desk by URL (P1)
A user pastes `https://mcp.edgedesk.hfsp.cloud/mcp` into ChatGPT (custom MCP server, "No authentication"),
Claude (custom connector) or Claude Code (`--transport http`) and can call the public tools with no clone,
build or key.
- **Given** the URL is added, **when** the client lists tools, **then** it sees the hosted tool set (below)
  with the same titles, annotations and descriptions as stdio.
- **Given** a 2025-era client, **when** it connects, **then** it is served statelessly from the same factory.

### US2 — A shared server stays safe and fair (P1)
- **Given** one client sends calls far above its limit, **then** it gets `isError` "rate limited" replies and
  other clients are unaffected.
- **Given** two clients evaluate the same market, **then** each gets its own unguessable evaluation ID and
  its own ticket; neither can read, use or evict the other's.
- **Given** any request, **then** no log line contains a tool argument, request body, wallet address, or
  returned ticket.

### US3 — Connect tab shows the URL option (P2)
The web app's "Connect your agent" tab gains a "By URL" option, with steps for ChatGPT, Claude and other remote
clients, and keeps the local (stdio) options for users who want every tool and their own ledger.

## Requirements

### Transport
- **FR-001**: Add an HTTP entry (`apps/mcp/src/http.ts`, run as `node apps/mcp/dist/http.js`) that serves
  `createMcpHandler(() => createServer(handlers, limiter, policy))` at `POST /mcp` via `toNodeHandler`, with
  `legacy: 'stateless'`. The stdio entry is unchanged. One engine, one `createServer`, one set of handlers.
- **FR-002**: `GET /healthz` returns `200 ok` with no other information. Every other path returns `404`.
- **FR-003**: Host header must equal the configured public host (`EDGE_MCP_PUBLIC_HOST`, e.g.
  `mcp.edgedesk.hfsp.cloud`); a request with an `Origin` header is refused unless that origin is in
  `EDGE_MCP_ALLOWED_ORIGINS` (empty by default; server-to-server clients such as ChatGPT send none).
- **FR-004**: The HTTP process binds to `127.0.0.1` only. Public traffic arrives through Cloudflare (tunnel or
  proxy); the client IP is taken from `CF-Connecting-IP` only when `EDGE_MCP_TRUST_CF=1`, otherwise from the
  socket. (Trusting a client-supplied header otherwise would let anyone pick their own rate-limit bucket.)

### Tool policy on the hosted server
The hosted profile is chosen by `EDGE_MCP_PROFILE=hosted` (the HTTP entry defaults to it; stdio stays `local`).

| Tool | Hosted | Why |
|---|---|---|
| `evaluate_world_market` | On | Reads and evaluates; agent passes World data. Sports path obeys FR-011. |
| `suggest_world_quotes` | On | Advisory numbers only. |
| `prepare_world_order` | On | Returns order arguments for PayBox, never submits; IDs per FR-006. |
| `check_world_order` | On | Re-check only. |
| `world_book_exposure` | On | Read-only; input holds a wallet address, so FR-009 applies strictly. |
| `prepare_ticket` | On | Builds an **unsigned** Phoenix transaction for a public key; the user signs in their wallet. Tighter per-client limit (it hits Solana RPC and Phoenix). |
| `open_order_in_wallet` | On | Builds a link to the web app; base URL from `EDGE_DESK_URL` (required, https, on the hosted server). |
| `ledger_summary` | On, read-only | Serves the calibration ledger aggregates shipped with the deploy; the paper section reports "not available on the hosted server". |
| `list_ideas`, `explain_idea` | **Off by default** | Live mode uses Edge Desk's World API key for everyone (Decision 2). Switch: `EDGE_HOSTED_WORLD_LIVE=1`. Fixture mode is never exposed on the hosted server (it is not tradable and would only confuse). |
| `record_world_fill` | **Off, not registered** | Writes the operator's paper ledger. On a shared server it would let anyone write into it. |

- **FR-005**: Tools that are off are not registered (they do not appear in `tools/list`). An extra kill switch
  `EDGE_MCP_DISABLED_TOOLS` (comma list) can turn off any other tool without a deploy of new code.
- **FR-006**: In the hosted profile, evaluation and ticket IDs are random (`crypto.randomBytes(16)`, base64url),
  so an ID is a capability only its caller holds. The input hash is still returned as `inputHash`. Stores are
  bounded per client (`EDGE_MCP_CLIENT_MAX_EVALUATIONS` 50, `..._MAX_TICKETS` 20); one client's flood evicts
  only its own entries. Local profile keeps today's deterministic IDs.
- **FR-007**: No hosted tool takes, returns, logs or stores a private key, seed phrase, or provider credential;
  tickets stay unsigned; users approve in PayBox or Solflare (constitution I and V, unchanged). Tool
  descriptions on the hosted server add: "This is a shared public server; never paste a key or seed phrase."

### Abuse limits
- **FR-008**: Limits, all set from env with the defaults below, refusals as `isError` tool results (or `429`
  for HTTP-level refusals):
  - per client: 30 tool calls/min, burst 10; `prepare_ticket` and `world_book_exposure` 6/min;
  - global per tool (protects the server's own Phoenix/Polymarket/RPC quotas): 120/min, burst 30;
  - concurrency: 4 in-flight requests per client, 64 overall (`503` beyond);
  - request body: `maxRequestBodySize` 512 KiB (the largest legitimate input, 50 positions with raw market
    objects, is well under that);
  - time: 20 s deadline per tool call (aborts upstream reads via the existing `signal`), Node
    `requestTimeout` 30 s, `headersTimeout` 10 s; `maxSubscriptions` 16 (the server has no change feeds).
- **FR-009**: Logging: one line per request with time, method, path, status, duration, tool name, and a client
  tag = HMAC(daily secret, IP) truncated. Never the body, arguments, results, wallet addresses, ticket contents
  or headers. Errors log the message only. A test asserts sensitive argument values never reach the logger.
- **FR-010**: Phoenix reads SHOULD be shared through a short cache (≤ 2 s, below every freshness limit) so many
  clients asking about the same market cost one upstream call. Every number still carries its source and
  read time (constitution II).

### Data terms switches
- **FR-011**: `EDGE_POLYMARKET_ENABLED` (default **off** in the hosted profile, on in local). When off, sports
  evaluations return "no reference price (Polymarket reference disabled on this server)" and make no
  Polymarket request. Polymarket prices stay read-live only, never stored or logged.
- **FR-012**: `EDGE_HOSTED_WORLD_LIVE` (default off; stays off until World Protocol Foundation gives written
  permission: its Terms §5b license is "solely for your own use", non-sublicensable, and §6e bars
  sublicensing or commercializing the Services without a separate written agreement) gates any use of Edge Desk's `WORLD_API_KEY` on the hosted
  server (FR-005 table).

### Access model: account sign-in (Decision 1, decided 2026-12-10)
Every `/mcp` request must carry an OAuth access token from **WorkOS AuthKit**. Edge Desk is the OAuth
*resource server* only: it never issues tokens, never sees a password, never runs a login page.
Facts checked against https://workos.com/docs/authkit/mcp on 2026-12-10: AuthKit supports Client ID
Metadata Documents (off by default, enable in Connect → Configuration) and DCR for older clients; access
tokens carry `aud` = the requested Resource Indicator; default access token life is 5 minutes; deleting a
user's authorization does not invalidate already-issued access tokens; ChatGPT and Codex use a stable CIMD
client ID because AuthKit supports RFC 9207.

- **FR-013**: Gate `/mcp` with `requireBearerAuth` from `@modelcontextprotocol/server` (web-standard form,
  in front of `handler.fetch`), `requiredScopes: []`, `expectedResource` = `EDGE_MCP_RESOURCE_URL`
  (e.g. `https://mcp.edgedesk.hfsp.cloud/mcp`), `resourceMetadataUrl` =
  `getOAuthProtectedResourceMetadataUrl(resource)`. Missing/invalid/expired token → `401` with the
  `WWW-Authenticate: Bearer … resource_metadata=…` challenge; nothing else is read from the request first.
- **FR-013a**: `verifyAccessToken` verifies the AuthKit JWT locally with `jose` (pinned 6.2.18) against the
  JWKS from AuthKit's metadata (`jwks_uri`, cached by `createRemoteJWKSet`): algorithm RS256 only, `iss` =
  `EDGE_AUTHKIT_ISSUER`, `aud` contains the resource URL, `exp` required, `typ` `at+jwt` when present.
  Returns `AuthInfo { token, clientId: payload.client_id ?? payload.azp ?? "", scopes, expiresAt: exp,
  resource, extra: { userId: sub } }`. Any failure → `OAuthError(InvalidToken)`; never a `500`, never the
  token in a log.
- **FR-013b**: Serve RFC 9728 metadata with `oauthMetadataResponse(request, { oauthMetadata,
  resourceServerUrl })` at `/.well-known/oauth-protected-resource/mcp` (and its AS-metadata mirror for
  clients that probe the origin). `oauthMetadata` is fetched from `${EDGE_AUTHKIT_ISSUER}/.well-known/
  oauth-authorization-server` at start-up and refreshed hourly; the server refuses to start if it cannot be
  fetched or its `issuer` differs from `EDGE_AUTHKIT_ISSUER`.
- **FR-013c**: The user identity is the token's `sub` (an AuthKit user ID). It is the only identifier
  Edge Desk stores: no email, name or IP address. Emails stay in WorkOS.

### Per-user limits, usage record and blocking
- **FR-016**: Limits apply per `sub` (replacing per-client in FR-006/FR-008; the IP bucket stays as a
  pre-auth layer for unauthenticated floods, 60 req/min per IP): 30 tool calls/min burst 10,
  `prepare_ticket` and `world_book_exposure` 6/min, **daily cap 500 tool calls** (UTC day), 4 in flight.
  Over a limit → `isError` "rate limited: <which limit>, resets at <time>". All from env.
- **FR-017**: Usage record: per user, per UTC day, per tool: call count, error count, rate-limited count.
  Held in memory, flushed every 60 s and on SIGTERM to `EDGE_MCP_USAGE_DIR` (default
  `<repo>/data/hosted-usage/`, gitignored) as `<YYYY-MM-DD>.json`, written atomically (temp file + rename).
  Loaded at start so daily caps survive a restart. Files older than `EDGE_MCP_USAGE_RETENTION_DAYS`
  (default 90) are deleted at start-up. No arguments, results or IPs are recorded.
- **FR-018**: Block list: `EDGE_MCP_BLOCKLIST_FILE` (default `<repo>/data/hosted-blocklist.json`, a JSON
  array of `sub` values), re-read when its mtime changes (checked at most every 10 s). A blocked user gets
  `403` with a plain message before any tool runs. Blocking takes effect immediately, unlike revoking in
  WorkOS (FR-013 facts).
- **FR-019**: Operator CLI `edge-mcp-admin` (in `apps/mcp`): `usage [--days N] [--top N]` (table of users by
  calls, with limit hits), `block <sub>`, `unblock <sub>`, `blocked`. It reads/writes only the files above;
  to see who a `sub` is, the runbook points to the WorkOS dashboard (Users).
- **FR-020**: Privacy notice: `apps/web/app/privacy/page.tsx` (linked from the Connect tab's "By URL"
  option) states: sign-in is handled by WorkOS; Edge Desk stores only your WorkOS user ID and daily
  per-tool call counts for 90 days, to enforce fair-use limits; no prompts, tool inputs, results, wallet
  addresses or IPs are stored; how to ask for deletion (info@hfsp.xyz).

### Hosting and secrets (pending Decision 3)
- **FR-014**: Deployment files only, no deploy in this spec: `deploy/hosted-mcp/` with a Dockerfile (or systemd
  unit), a `cloudflared` config example, and `docs/hosted-mcp.md` (runbook: secrets, limits, kill switches,
  rollback). Secrets come from the host's secret store (systemd credentials / root-only env file on a server,
  Keychain on the Mac mini); nothing secret is committed; `.env.example` gains only empty or non-secret keys.

### Connect tab
- **FR-015**: `apps/web/components/connect-tab.tsx` gains a first option "By URL (no install)" when
  `NEXT_PUBLIC_EDGE_MCP_URL` is set (hidden until the server is live): ChatGPT (Settings → add custom MCP
  server, auth "No authentication"), Claude (Settings → Connectors → add custom connector), Claude Code
  (`claude mcp add --transport http edge-desk <url>`), Codex and other remote clients (syntax checked against
  their docs at implementation). It states which tools the hosted server leaves out and why, and that the
  local options give every tool and a private ledger. The current "Edge Desk … is not hosted" sentence is
  replaced.

## Success Criteria
- **SC-001**: An HTTP integration test (SDK client over Streamable HTTP, ephemeral port) lists the hosted tool
  set, calls a tool in both 2026-07-28 and 2025-era modes, and gets `413`, `429`/rate-limited, Host-refused and
  Origin-refused cases right.
- **SC-002**: Two simulated clients evaluating identical inputs get different IDs and cannot use each other's.
- **SC-003**: With `EDGE_POLYMARKET_ENABLED` off, a sports evaluation makes zero Polymarket requests (fetch spy).
- **SC-004**: A log-capture test shows no argument value, wallet address or body fragment in any log line.
- **SC-005**: Full gate passes: `pnpm lint && pnpm build && pnpm typecheck && pnpm test`; MCP Inspector
  `tools/list` works against the local HTTP server.
- **SC-006**: Codex second review via the AX task board (the PR exposes ticket building to the public).

## Decisions (owner)
1. **Access model** — DECIDED 2026-12-10: account sign-in via WorkOS AuthKit, with per-user limits, usage
   record and block list (FR-013–FR-020). Owner creates the WorkOS account and environment.
2. **Data terms** — DECIDED 2026-12-10: build with World live and Polymarket off; owner asks World for written
   permission (Terms §5b, §6e). Switching on is one env var each.
3. **Host** — OPEN (blocks deploy only): small dedicated server behind Cloudflare (recommended) vs. Mac mini behind a Cloudflare Tunnel vs.
   the current VPS.

## Not done (stated)
- No login pages or token issuing in Edge Desk (WorkOS does it); no per-user ledgers yet (`record_world_fill` stays off).
- No deploy, DNS or server changes in this spec's PR.
- No multi-instance scaling: one process, in-memory stores and limits (enough for a hackathon-stage product).
