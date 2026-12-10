# Plan: Hosted MCP server

## Shape
```
Cloudflare (TLS, DDoS, optional WAF rate rule)
   │  tunnel (cloudflared) or proxy locked to Cloudflare IPs
   ▼
127.0.0.1:8787  node apps/mcp/dist/http.js          ← new entry, EDGE_MCP_PROFILE=hosted
   ├─ GET /healthz
   └─ POST /mcp → guard (Host, Origin, IP pre-auth bucket)
                 → requireBearerAuth (WorkOS AuthKit JWT via jose + JWKS) → 401 challenge / AuthInfo{sub}
                 → block list (403) → per-user + daily + global limits, usage record
                 → toNodeHandler(createMcpHandler(factory, { legacy: 'stateless', maxRequestBodySize: 512 KiB }))
                 → createServer(handlers, limiter, policy)   ← same server.ts, tools filtered by policy
                 → createHandlers({ idMode: 'random', polymarketEnabled, worldLive, clientId })
```

## Files
| File | Change |
|---|---|
| `apps/mcp/src/hosted-config.ts` | New. Parse and validate env into a frozen config (profile, host, origins, limits, switches). Pure; unit tested. |
| `apps/mcp/src/tool-policy.ts` | New. `toolsFor(profile, config)` → set of registered tool names (table in spec). Pure; unit tested. |
| `apps/mcp/src/client-limit.ts` | New. Per-client token buckets + global per-tool buckets + concurrency counter; reuses `rate-limit.ts` bucket maths; bounded map with idle eviction. |
| `apps/mcp/src/auth.ts` | New. AuthKit metadata fetch/refresh, jose JWKS verifier → `AuthInfo` (FR-013a/b). |
| `apps/mcp/src/usage-store.ts` | New. Per-user/day/tool counters, atomic JSON flush, reload, retention (FR-017). |
| `apps/mcp/src/blocklist.ts` | New. Block list file with mtime reload (FR-018). |
| `apps/mcp/src/admin.ts` | New. `edge-mcp-admin` CLI (FR-019). |
| `apps/web/app/privacy/page.tsx` | New. Privacy notice (FR-020). |
| `apps/mcp/src/http.ts` | New. `node:http` server on 127.0.0.1, guard, `/healthz`, mounts the handler; graceful shutdown on SIGTERM. |
| `apps/mcp/src/request-log.ts` | New. The only logger the HTTP entry uses; fixed fields only (FR-009). |
| `apps/mcp/src/server.ts` | `createServer(handlers, limiter, policy?)`: register only allowed tools; hosted description suffix. Client identity reaches handlers through the request context (`ctx.http?.req`), not a global. |
| `apps/mcp/src/handlers.ts` | Options `idMode`, `polymarketEnabled`, `worldLive`; per-client store bounds keyed by client tag. Default behaviour unchanged for stdio. |
| `apps/mcp/package.json` | Add `@modelcontextprotocol/node` 2.1.2 and `jose` 6.2.18 (pinned). `bin`: `edge-mcp-http`, `edge-mcp-admin`. |
| `apps/web/components/connect-tab.tsx` | "By URL" option (FR-015). |
| `deploy/hosted-mcp/` | Dockerfile, `cloudflared.example.yml`, systemd unit example. No secrets. |
| `docs/hosted-mcp.md`, `README.md`, `skill/SKILL.md` | Runbook, URL, hosted tool list. |
| `.env.example` | New keys, empty or non-secret defaults. |

## Choices and why
- **`createMcpHandler` + `toNodeHandler`** rather than a hand-written transport: it is the SDK's own HTTP entry
  for this protocol version, serves both protocol eras from the one factory, and already enforces the body
  limit before parsing.
- **Plain `node:http`, no Express/Hono app**: the surface is two routes; fewer dependencies to audit.
- **Policy filters registration, not calls**: a tool that is off does not exist for the client, so no
  description or schema leaks and no path can reach it.
- **Random IDs only in hosted mode**: keeps every existing stdio test and behaviour, removes cross-user
  collision and guessing on the shared server.
- **Limits in-process**: one process is enough at this stage; Cloudflare's free rate-limiting rule is a second
  layer in front, not a replacement.

## Hosting comparison (Decision 3)
| | Current VPS | Mac mini + Cloudflare Tunnel | Small dedicated server + Cloudflare |
|---|---|---|---|
| Performance | ~95% CPU steal (memory note `project-vps-reorg`): risks the 20 s deadline and the 60–120 s freshness windows | Fast, idle most of the time | Fast enough; dedicated vCPU share |
| Isolation | Shared with bots/apps | Public, unauthenticated traffic lands on a machine on your home network that also holds your Keychain and other projects | Nothing else on the box |
| Uptime | Datacenter | Home power and internet | Datacenter |
| Open ports | Must manage firewall | None (tunnel dials out) | None with a tunnel, or 443 locked to Cloudflare IPs |
| Secrets | Env file | Keychain (already wired: `keychain-env.ts`) | systemd credentials / root-only env file |
| Cost | Already paid | Free | A few euros a month (check current pricing before ordering) |
| Plan fit | Plan is to move off it | Matches "apps → Mac mini" plan | New box |

Also considered: Vercel (where the web app lives). Rejected for now: functions do not keep the in-memory
evaluation/ticket stores between calls (evaluate → prepare would break), and shared egress IPs collide with
Phoenix's per-IP limits.

**Recommendation: small dedicated server with `cloudflared` (no open ports).** The deciding reason is
isolation: a public endpoint anyone can call should not run on the machine that holds your Keychain and home
network. The Mac mini is a fine free fallback for a short demo window.

## Access model (Decision 1 — decided: WorkOS AuthKit sign-in; options weighed below)
- **Public, strict limits (recommended)**: works in ChatGPT today (it supports only OAuth or no auth), zero
  signup friction for judges and users, nothing to store or leak. Cost: you cannot ban a person, only an IP;
  everyone shares the server's upstream quotas, which FR-008's global caps protect.
- **Per-user API keys**: lets you identify and revoke users and give higher limits. Cost: does not work in
  ChatGPT without building OAuth (an API key in the URL would end up in logs and screenshots); needs signup, key
  hashing, revocation and a support path.
- Path: ship public now; add optional keys (higher limits) later if abuse or demand shows up.

## Risks
- Phoenix rate-limits the server's IP: global caps + the 2 s shared cache; if hit, tools return the existing
  "Phoenix unavailable" errors, never stale numbers.
- Prompt injection through market text is unchanged: descriptions already mark returned text as untrusted.
- A future tool added to `server.ts` must be added to `tool-policy.ts` to be exposed; the default is **off**
  (a test fails if a registered tool has no policy entry).

## Review
Codex second review via the AX task board on the PR (ticket building becomes publicly reachable). Constitution
principles touched: I, II, V, Security Requirements.
