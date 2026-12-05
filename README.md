# Edge Desk

Edge Desk tells you whether a World prediction market is priced right, and prepares the trade if it is not.

It prices World markets against a fair value built from Phoenix perp prices (and from Polymarket for
sports), shows the edge after all fees and after walking the order book, and prepares tickets: a World
order for PayBox's approval queue and a Phoenix hedge you sign in Solflare. Edge Desk never signs,
never submits and never holds keys. Agents prepare, humans approve
([constitution](.specify/memory/constitution.md) v1.1.0, principle V).

Built for the Solana **Perps and Prediction Markets** hackathon (2–8 Dec 2026). Judges: World
(world.xyz prediction markets), Phoenix (perps), Solflare (wallet). Demo: [docs/demo-script.md](docs/demo-script.md).

> Research software. Not financial advice. Perpetuals and prediction markets can lose your whole stake.

## In two minutes

1. the agent reads a live World market through **World's own MCP** (via PayBox) and passes it to Edge Desk.
2. `evaluate_world_market` returns a verdict (`edge-yes`, `edge-no`, `no-edge`, `stale`, …) with the fair
   value, the fill and fees for each side, and the source and age of every input. `no-edge` is a normal answer.
3. `prepare_world_order` turns an edge into a World ticket. The user's own agent session submits it once to
   PayBox, and **the user approves or denies it in PayBox**, not in Edge Desk.
4. `world_book_exposure` turns the user's World book into a BTC delta and a Phoenix perp hedge.
   `open_order_in_wallet` opens it pre-filled in the web app, where the user reviews it and signs in **Solflare**.

## MCP tools

Eleven tools on one stdio server. Protocol MCP 2026-07-28 via the official `@modelcontextprotocol/server`
2.4.0 and `serveStdio`; 2025-era clients that open with `initialize` are served too. Checked with MCP
Inspector in both eras ([spec 018](specs/018-mcp-2026-07-28/spec.md)). Each tool is rate limited in process
(default 60 calls per minute, burst 20; `EDGE_MCP_RATE_PER_MIN`, `EDGE_MCP_RATE_BURST`).

| Tool | What it does |
|---|---|
| `evaluate_world_market` | Evaluate a World market read through World's MCP, after all fees and book depth |
| `suggest_world_quotes` | Advisory two-sided quotes around fair value, next to World's own (places nothing) |
| `prepare_world_order` | Prepare a World order ticket with the exact PayBox `world_buy_outcome` arguments |
| `check_world_order` | Re-check a prepared World ticket on fresh data right before submitting |
| `record_world_fill` | Record a World fill in the paper ledger after PayBox reports it |
| `world_book_exposure` | World book BTC exposure and a suggested Phoenix hedge |
| `list_ideas` | List mispricing ideas from World's REST API, ranked by net edge |
| `explain_idea` | Explain one idea: inputs with source and timestamp, fee breakdown |
| `prepare_ticket` | Prepare an unsigned Phoenix order (base64 v0 transaction plus summary) |
| `open_order_in_wallet` | Build a link that opens the web app with a Phoenix order pre-filled |
| `ledger_summary` | Report from the calibration and paper ledgers |

World data comes from World's MCP, read by the agent and passed in. Edge Desk treats it as untrusted input,
labels it "passed by agent" and cannot verify it. Edge Desk reads Phoenix and Polymarket itself.
The agent guide is [skill/SKILL.md](skill/SKILL.md).

## How markets are priced

- **Hourly BTC Up/Down** (`WXBTC60M-…`): lognormal probability that the 60-second TWAP close is at or above
  the open, from the Phoenix mark and realized volatility, plus a per-market Phoenix − Chainlink basis
  measured at the open minute (World settles on Chainlink).
- **BTC year barrier** (for example "BTC below $45k at any point in 2026"): touch probability by the
  reflection principle, 14-day hourly Phoenix volatility, and the year-to-date extreme bridged to now minute
  by minute with Phoenix 1-minute candles.
- **Sports games**: Polymarket moneyline for the same game, read live, de-vigged proportionally. World rule
  texts are checked per league. NFL ties pay 50/50 on World, so NFL stakes are withheld. Polymarket is
  another prediction market, not a sharp bookmaker: agreement is evidence, not proof. Display only, no ticket.

## Evidence

All numbers below come from data committed in `services/recorder/fixtures/world-history/` (World quotes
recorded read-only through World's MCP; Phoenix 1-minute candles). Run `pnpm install && pnpm build` first.

**Calibration** ([spec 015](specs/015-world-calibration/spec.md)), 36 settled World hourly BTC markets,
2 Dec 06:00 – 3 Dec 17:00 UTC, 432 quote rows:

| Forecast | Brier score (lower is better) |
|---|---|
| Edge Desk model, open-minute basis | 0.1299 |
| World mid price | 0.1329 |
| Edge Desk model, no basis | 0.1725 |
| Always 0.5 | 0.2500 |

Phoenix traded on average $76 above World's Chainlink open price (sd $33, n = 36). The claim is that the
model is **level with World, not better**: 36 markets is a small sample and no significance is claimed.

```bash
pnpm --filter @edge-desk/recorder world-calibration --in fixtures/world-history --basis=open --no-write
pnpm --filter @edge-desk/recorder world-calibration --in fixtures/world-history --no-write   # no basis
```

**Market-making simulation** ([spec 017](specs/017-world-liquidity-desk/spec.md)), advisory only, because
World has no public maker access. At k 0.4 the suggested quotes are about 12¢ wide against World's ~22¢.
Simulated PnL over the same 36 markets ranges from −$91 (fills only when World's price crossed ours: the
conservative end) to +$136 (100% of recorded volume captured: an upper bound). Read it as a range, not a forecast.

```bash
pnpm --filter @edge-desk/recorder world-mm-sim --in fixtures/world-history --no-write
```

**Sports matching** ([spec 016](specs/016-sports-fair-value/tasks.md)): 246 of 260 open World games
matched to Polymarket, all 246 confirmed by an independent check (100% precision), plus 20 checked by hand.
Kalshi is not used: its developer agreement bars storing or sharing its data. Polymarket is read live only;
no Polymarket prices are committed.

**Book hedge** ([spec 014](specs/014-world-book-hedge/spec.md)): analytic deltas match finite differences
to about 1e-8. Hedges are capped by the $100 ticket limit, so a large book gets a partial hedge.

## Safety

- $100 hard cap per ticket. Phoenix size caps that do not depend on price: BTC 0.01, ETH 0.2, SOL 5.
- A Phoenix quote is refused when mark and oracle differ by more than 2%.
- Transaction bytes are decoded and checked against the ticket summary before the wallet sees them.
- World tickets expire after about 2 minutes, are re-checked on fresh data before submitting, and need the
  user's approval in PayBox. Autonomous (non-approval) grants are not allowed.
- World fee: World's docs state no protocol trading fee ([docs.world.xyz/concepts/fees.md](https://docs.world.xyz/concepts/fees.md)),
  so the fee is set to 0 in your local settings. PayBox may add its own platform fee, shown on its approval screen.
  With the fee unset, Edge Desk treats it as unverified and suggests no stake.
- No private key or seed phrase is ever requested, accepted or stored. Market text is treated as untrusted.

**Reviews.** Every change to the money path (pricing, fees, transaction building, signing) was reviewed by
Codex until it returned SHIP. A full security audit (Cloudflare security-audit-skill method plus `cso`)
found no critical, high or medium issues; the 6 low findings are fixed (PR #31). `pnpm audit` and gitleaks are clean.
**Tests:** 1125 passing (`pnpm test`, 88 files, 4 Dec 2026).

## Quick start

Needs Node ≥ 22 and pnpm 9.

```bash
pnpm install && pnpm build
cp .env.example .env              # local settings, gitignored; never put keys in it
```

Add the World fee you have confirmed to `.env` (World's docs say 0; PayBox may add its own platform fee,
shown on its approval screen). One setting covers the MCP tools, the CLI, the scanner and the web app:

```bash
EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT=0
```

**World API key (optional).** Without it, `list_ideas` and the web scanner use fixture data, clearly labelled
and never tradable. `evaluate_world_market` needs no key: World data comes from World's MCP. To use a key,
store it in the macOS Keychain (you are prompted for it; it is never written to a file):

```bash
security add-generic-password -a "$USER" -s edge-desk-world-api-key -U -w
```

The MCP server, CLI and web app read it from there at start.

**MCP server** (stdio): `node apps/mcp/dist/index.js`. Client config, with the absolute path of your checkout:

```json
{
  "mcpServers": {
    "edge-desk": {
      "command": "node",
      "args": ["/absolute/path/to/edge-desk/apps/mcp/dist/index.js"]
    }
  }
}
```

the MCP client: `your MCP client's add command: node "$PWD/apps/mcp/dist/index.js"` from the repo root.
Add World's MCP (through PayBox) to the same client so the agent can read World and pass it to Edge Desk.

**CLI** (`edge` = `node apps/mcp/dist/cli.js`, same engine):

```bash
node apps/mcp/dist/cli.js --help
node apps/mcp/dist/cli.js ideas --min-edge 0.02
node apps/mcp/dist/cli.js evaluate --world-json market.json --stake 10   # { market, orderbook, read_at }
node apps/mcp/dist/cli.js book --positions-json book.json
node apps/mcp/dist/cli.js open BTC long 0.002 --slippage 30 --print
```

**Web app**: `pnpm --filter @edge-desk/web dev`, then open http://127.0.0.1:3055. Install the Solflare
browser extension to review and sign Phoenix orders. The web app reads the same repo-root `.env` and the
Keychain key (its `dev`/`start` scripts run through `scripts/with-keychain.mjs`); `apps/web/.env.example`
lists the web-only settings.

## Honest limits

- The model is level with World on calibration, not better, on a 36-market sample.
- World data from World's MCP is passed by the agent; Edge Desk labels it untrusted and cannot verify it.
- Market making is a simulation only. World offers no public way to post quotes.
- The shapes of World fills and filled positions are partly unverified: the test wallet held no live positions.
- The $100 ticket cap makes hedges of larger books partial.
- Polymarket agreement is evidence, not proof. Polymarket's own rules are not checked by code.
- World settles on Chainlink, Edge Desk reads Phoenix; the basis between them is estimated per market and varies.
- NFL stakes are withheld because a tie pays 50/50.
- A delta hedge does not remove the jump risk of a binary at settlement.

## Built during the hackathon

Everything here was written during the hackathon (2–8 Dec 2026), one spec, branch and PR per feature,
reviewed by Codex on the money path:

| Spec | Feature |
|---|---|
| 001 | World fair-value scanner: Up/Down pricing, edge after fees |
| 002 | Paper ledger and model calibration |
| 003 | Phoenix hedge sizing and unsigned order building |
| 004 | Ticket limits and Solflare signing (Wallet Standard) |
| 005 | Web terminal: scanner, idea drawer, ticket drawer |
| 006 | MCP server and `edge` CLI |
| 007 | altFINS signal cards with a measured record |
| 008 | Copy-trader leaderboard (skill vs luck) |
| 011 | `evaluate_world_market` on data read through World's MCP |
| 012 | World order tickets approved in PayBox |
| 013 | BTC barrier (touch) pricer |
| 014 | World book BTC delta and Phoenix hedge |
| 015 | World calibration report |
| 016 | Sports fair value from Polymarket |
| 017 | Liquidity desk: quote advisor and paper market maker |
| 018 | MCP server on protocol 2026-07-28 |

The `009-*` branches integrated and hardened 001–008 (signing, hand-off link, pinned markets); PR #31 holds
the security audit fixes. Specs are in [specs/](specs/).

**Ported code.** One commit ports pre-hackathon code (2ca2739, "Port from lpsmurf/polysharp"):
`packages/core/src/devig.ts` (logic unchanged, plus a new `clvPoints`) and `packages/core/src/kelly.ts`
(rewritten to be fee-aware with injected parameters), from the author's private `polysharp` repo
(Oct–Nov 2026). No other code was ported.

## Layout

```
apps/mcp        MCP server and edge CLI (prepares, never signs)
apps/web        Next.js terminal, Solflare via Wallet Standard
packages/core   pricing, edge, sizing, deltas, ledger maths (pure, no I/O)
packages/venue-world, venue-phoenix, venue-polymarket   one venue each
packages/ticket the only place venues meet; builds unsigned transactions
services/recorder, altfins-export   recorder, reports, simulations
```

Contributor rules: [AGENTS.md](AGENTS.md). Plans: [docs/PLAN.md](docs/PLAN.md), [docs/WORLD-MCP-PLAN.md](docs/WORLD-MCP-PLAN.md).
Gate: `pnpm lint && pnpm build && pnpm typecheck && pnpm test`.

## Links

- World docs: https://docs.world.xyz · Phoenix: https://phoenix.trade · Solflare: https://solflare.com
- MCP specification: https://modelcontextprotocol.io/specification
- License: [MIT](LICENSE). Recorded third-party market data is not MIT: see [NOTICE](NOTICE).
- Security: [SECURITY.md](SECURITY.md), report privately to info@hfsp.xyz.
