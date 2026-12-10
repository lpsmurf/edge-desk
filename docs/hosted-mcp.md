# Hosted MCP server

Spec: [`specs/029-hosted-mcp`](../specs/029-hosted-mcp/spec.md). Anyone can add Edge Desk to their agent by URL,
for example `https://mcp.edgedesk.hfsp.cloud/mcp`. Same tools and engine as the local (stdio) server, with the
tools that are unsafe on a shared server left out. No tool signs or submits; tickets stay unsigned and users
approve in PayBox or Solflare.

## Run locally

```bash
pnpm build
EDGE_MCP_ALLOWED_HOSTS=127.0.0.1 node apps/mcp/dist/http.js
claude mcp add --transport http edge-desk-local http://127.0.0.1:8787/mcp
```

## What is exposed

| On | Off |
|---|---|
| evaluate_world_market, suggest_world_quotes, prepare_world_order, check_world_order, world_book_exposure, prepare_ticket, open_order_in_wallet (needs `EDGE_DESK_URL` https), ledger_summary (calibration only) | record_world_fill (writes the operator's ledger), list_ideas and explain_idea (use the operator's World key; `EDGE_HOSTED_WORLD_LIVE=1` plus `WORLD_API_KEY` turns them on) |

Each client (IP, via Cloudflare) gets its own evaluation and ticket stores with random, unguessable ids.

## Settings (`/etc/edge-desk/mcp.env` on the server)

| Variable | Default | Meaning |
|---|---|---|
| `EDGE_MCP_ALLOWED_HOSTS` | `mcp.edgedesk.hfsp.cloud` | Host header values accepted |
| `EDGE_MCP_ALLOWED_ORIGINS` | empty | Browser origins accepted (server-to-server clients send none) |
| `EDGE_MCP_TRUST_CF` | off | Take the client IP from `CF-Connecting-IP`; set `1` only behind Cloudflare |
| `EDGE_MCP_BIND`, `EDGE_MCP_PORT` | `127.0.0.1`, `8787` | Listen address (the container sets `0.0.0.0` on its private network) |
| `EDGE_MCP_CLIENT_RATE_PER_MIN` / `_BURST` | 30 / 10 | Tool calls per client |
| `EDGE_MCP_HEAVY_RATE_PER_MIN` / `_BURST` | 6 / 3 | prepare_ticket, world_book_exposure per client |
| `EDGE_MCP_GLOBAL_RATE_PER_MIN` / `_BURST` | 120 / 30 | Per tool across all clients (protects upstream quotas) |
| `EDGE_MCP_CLIENT_CONCURRENCY` / `EDGE_MCP_GLOBAL_CONCURRENCY` | 4 / 64 | In-flight requests |
| `EDGE_MCP_MAX_BODY_BYTES` | 524288 | Larger requests get 413 |
| `EDGE_MCP_TOOL_TIMEOUT_MS` | 20000 | Per-call deadline |
| `EDGE_MCP_MAX_CLIENTS`, `EDGE_MCP_CLIENT_IDLE_MS` | 2000, 30 min | Per-client stores kept; at capacity new clients get 503 (only idle clients are dropped) |
| `EDGE_MCP_NEW_CLIENTS_PER_MIN` / `_BURST` | 60 / 30 | New clients admitted per minute |
| `EDGE_MCP_CLIENT_MAX_EVALUATIONS` / `_MAX_TICKETS` | 200 / 50 | Per-client store size |
| `EDGE_POLYMARKET_ENABLED` | off | Polymarket sports reference (check Polymarket's terms first) |
| `EDGE_HOSTED_WORLD_LIVE` | off | list_ideas / explain_idea with the operator's World key (check World's terms first) |
| `EDGE_MCP_DISABLED_TOOLS` | empty | Kill switch: comma list of tools to turn off |
| `EDGE_DESK_URL` | unset | Web app URL for open_order_in_wallet links (https) |
| `CALIBRATION_LEDGER` | `data/calibration.jsonl` | Calibration ledger served by ledger_summary |

Secrets (`WORLD_API_KEY` only if World live is on, `SOLANA_RPC_URL` if it carries a key) go in the same
root-owned file, never in the repo. `TUNNEL_TOKEN` goes in `/etc/edge-desk/tunnel.env`.

## Known limit: one IP = one client

Without sign-in the server can only tell clients apart by IP. Users behind one address (an office NAT, or
every ChatGPT user, who all reach the server from OpenAI's egress) share one rate budget and one store.
Random ids keep their evaluations and tickets private to whoever holds the id, but one heavy user can use up
the shared budget or push out others' evaluations. If that shows up in the logs, raise the per-client limits
(`EDGE_MCP_CLIENT_RATE_*`, `EDGE_MCP_CLIENT_MAX_*`) or add OAuth (a later spec).

## Logs

One JSON line per request and per tool call: time, client tag (HMAC of the IP under a key that rotates daily
and is never stored), method, path, status, tool, outcome, duration. Never bodies, arguments, results,
headers or wallet data.

## Deploy (only with the owner's go-ahead)

1. Small dedicated server with Docker. Create a Cloudflare Tunnel for `mcp.edgedesk.hfsp.cloud` pointing at
   `http://mcp:8787`; put its token in `/etc/edge-desk/tunnel.env` as `TUNNEL_TOKEN=...`.
2. Write `/etc/edge-desk/mcp.env` (mode 600) with at least `EDGE_MCP_TRUST_CF=1` and
   `EDGE_DESK_URL=https://edgedesk.hfsp.cloud`.
3. `docker compose -f deploy/hosted-mcp/compose.yml up -d --build`, then
   `curl https://mcp.edgedesk.hfsp.cloud/healthz`.
4. Set `NEXT_PUBLIC_EDGE_MCP_URL=https://mcp.edgedesk.hfsp.cloud/mcp` on the web app to show "By URL".

Rollback: `docker compose ... down`, or turn tools off with `EDGE_MCP_DISABLED_TOOLS` and restart.
