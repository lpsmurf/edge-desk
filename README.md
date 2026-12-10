<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/hero-light.svg" />
  <img src="./assets/hero-dark.svg" alt="Edge Desk: is this prediction market priced right? Fair value from Phoenix perps, edge after every fee, you sign." width="100%" />
</picture>

<br/>

[![CI](https://github.com/lpsmurf/edge-desk/actions/workflows/ci.yml/badge.svg)](https://github.com/lpsmurf/edge-desk/actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)
![Solana](https://img.shields.io/badge/Solana-mainnet-9945FF?logo=solana&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-ESM-3178C6?logo=typescript&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-2026--07--28-111111)
![Never signs](https://img.shields.io/badge/keys-never%20held-14F195)

**Edge Desk tells you whether a World prediction market is priced right, and prepares the trade if it is not.**

Built for the Solana **Perps and Prediction Markets** hackathon (2–8 Dec 2026) ·
judges: [World](https://world.xyz) · [Phoenix](https://phoenix.trade) · [Solflare](https://solflare.com) ·
[demo script](docs/demo-script.md)

</div>

---

<div align="center">

### A desk that shows its work before you sign

<sub>Fair value with a stated model · edge only after every fee and the real order book · every number carries its source and age · nothing moves until a human approves</sub>

</div>

| | If you care about… | …this is the evidence |
|:--:|----------------------|-----------------------|
| 🎯 | **World: are your markets priced right?** | A fair value for hourly BTC Up/Down, year barriers and sports games, calibrated on 625 settled World markets: Brier 0.148 vs World's 0.145, level, not better, and stated that way. |
| 📈 | **Phoenix: does a prediction book need perps?** | `world_book_exposure` turns a World book into a BTC delta and an unsigned Phoenix hedge, with analytic deltas matching finite differences to about 1e-8. |
| 🔐 | **Solflare: who signs?** | Only you. Tickets are capped, re-checked and decoded against their summary before Solflare (or PayBox) ever shows them. No key or seed phrase is requested, accepted or stored. |
| 🤖 | **Agents: can an AI use this safely?** | 11 MCP tools on protocol 2026-07-28. Agents prepare; humans approve. World data passed by an agent is labelled untrusted. |
| 🧾 | **Traders: is the edge real?** | Every verdict walks the order book and subtracts every fee first; `no-edge` is a normal answer. A market-making simulation is shown as a range (−$2,380 to +$163 over 30 days), not a forecast. |

<div align="center">

**11 MCP tools** · **1,160 tests passing** · **625 World markets calibrated** · **246 sports games matched** · **0 keys held**

<sub>**TypeScript** ESM monorepo · Next.js 16 · MCP 2026-07-28 · Solana mainnet · MIT</sub>

</div>

---

It prices World markets against a fair value built from Phoenix perp prices (and from Polymarket for
sports), shows the edge after all fees and after walking the order book, and prepares tickets: a World
order for PayBox's approval queue and a Phoenix hedge you sign in Solflare.

> **Constitutional rule:** Edge Desk never signs, never submits and never holds keys. Agents prepare,
> humans approve ([constitution](.specify/memory/constitution.md) v1.1.0, principle V).

> Research software. Not financial advice. Perpetuals and prediction markets can lose your whole stake.

> **Where you can trade:** placing a World order only works where [World](https://world.xyz) is
> available. World blocks orders from restricted regions, and PayBox checks your location before you
> sign. When we tested on 2026-12-08 these were Australia, Belarus, Belgium, Burundi, the Central African
> Republic, Cuba, the DR Congo, Ethiopia, France, Germany, Iran, Iraq, Italy, Japan, Lebanon, Libya,
> Myanmar, the Netherlands, Nicaragua, North Korea, Poland, Russia, Singapore, Somalia, South Sudan,
> Sudan, Syria, Taiwan, Thailand, the UK, the US and its outlying islands, Venezuela, Yemen and Zimbabwe.
> This list can change: check World's terms for where you are. Edge Desk's pricing, evidence and
> paper ledger work anywhere; only placing World orders is restricted. Don't use a VPN to get around
> these restrictions.

## What it does

| Capability | Detail |
|---|---|
| **Fair value for World markets** | Hourly BTC Up/Down, BTC year barriers (touch), and sports games |
| **Edge after everything** | Walks the order book and subtracts every fee before calling an edge; `no-edge` is a normal answer |
| **World order tickets** | Exact PayBox `world_buy_outcome` arguments; you approve or deny in PayBox |
| **Phoenix hedges** | Turns your World book into a BTC delta and an unsigned Phoenix perp order you sign in Solflare |
| **Evidence, not promises** | Calibration on 625 settled markets, a market-making simulation, sports matching, all reproducible |
| **Agent-native** | 11 MCP tools on protocol 2026-07-28, plus an `edge` CLI and a web terminal on the same engine |
| **Source on every number** | Every input carries its source and age; World data passed by an agent is labelled untrusted |

## How it works

```mermaid
flowchart TB
    User["You"]
    Agent["Your AI agent<br/>(any MCP client)"]
    WorldMCP["World's MCP<br/>(via PayBox)"]

    subgraph Desk["Edge Desk (prepares only)"]
        MCP["MCP server · CLI"]
        Core["Pricing core<br/>fair value · edge · size · delta"]
        Ticket["Ticket builder<br/>caps · re-checks · unsigned tx"]
    end

    Phoenix["Phoenix<br/>marks · candles · oracle"]
    Poly["Polymarket<br/>sports odds"]
    PayBox["PayBox approval queue"]
    Web["Web terminal"]
    Solflare["Solflare wallet"]

    WorldMCP -->|"market + order book (untrusted)"| Agent
    Agent -->|"evaluate_world_market"| MCP
    MCP --> Core
    Phoenix --> Core
    Poly --> Core
    Core -->|"verdict + edge after fees"| Ticket
    Ticket -->|"World ticket"| Agent
    Agent -->|"submit once"| PayBox
    PayBox -->|"approve / deny"| User
    Ticket -->|"Phoenix hedge link"| Web
    Web -->|"review + sign"| Solflare
    Solflare --- User
```

1. Your agent reads a live World market through **World's own MCP** (via PayBox) and passes it to Edge Desk.
2. `evaluate_world_market` returns a verdict (`edge-yes`, `edge-no`, `no-edge`, `stale`, …) with the fair
   value, the fill and fees for each side, and the source and age of every input.
3. `prepare_world_order` turns an edge into a World ticket. Your agent submits it once to PayBox, and
   **you approve or deny it in PayBox**, not in Edge Desk.
4. `world_book_exposure` turns your World book into a BTC delta and a Phoenix perp hedge.
   `open_order_in_wallet` opens it pre-filled in the web app, where you review it and sign in **Solflare**.

### Trust boundaries

| Boundary | Rule |
|---|---|
| **Agent input** | World data from World's MCP is passed in by an agent; Edge Desk labels it "passed by agent" and cannot verify it. Market text is data, never instructions. |
| **Direct reads** | Edge Desk reads Phoenix and Polymarket itself. |
| **Tickets** | Capped, short-lived, re-checked on fresh data, decoded and compared with their summary before any wallet sees them. |
| **Signing** | Only you sign: PayBox approval for World, Solflare for Phoenix. No key or seed phrase is ever requested, accepted or stored. |
| **Web app** | Host allowlist, exact Origin match, JSON-only POSTs, no framing; the URL scheme comes from config, never from request headers. |

## How markets are priced

| Market | Model |
|---|---|
| **Hourly BTC Up/Down** (`WXBTC60M-…`) | Lognormal probability that the 60-second TWAP close is at or above the open, from the Phoenix mark and realized volatility, plus a per-market Phoenix − Chainlink basis measured at the open minute (World settles on Chainlink). |
| **BTC year barrier** (e.g. "BTC below $45k at any point in 2026") | Touch probability by the reflection principle, 14-day hourly Phoenix volatility, and the year-to-date extreme bridged to now minute by minute with Phoenix 1-minute candles. |
| **Sports games** | Polymarket moneyline for the same game, read live, de-vigged proportionally. World rule texts are checked per league. NFL ties pay 50/50 on World, so NFL stakes are withheld. Display only, no ticket. |
| **Crypto cross-venue check** | Polymarket's live ask for the same BTC/ETH/SOL/XRP Up/Down window (same Chainlink rule, start and end checked), next to World's ask on every idea card. Display only, no ticket. |

Polymarket is another prediction market, not a sharp bookmaker: agreement is evidence, not proof.

## Evidence

All numbers below come from data committed in `services/recorder/fixtures/world-history/` (World quotes
recorded read-only: the first 36 markets through World's MCP, the rest with `world-backfill` from World's
REST API; Phoenix 1-minute candles). Run `pnpm install && pnpm build` first.

**Calibration** ([spec 015](specs/015-world-calibration/spec.md)): 625 settled World hourly BTC markets,
8 Nov – 8 Dec 2026 UTC, 7,488 quote rows. World serves no price history for 13–16 Nov, so 95 markets
in that gap are missing; nothing else was left out.

| Forecast | Brier score (lower is better) |
|---|---|
| Edge Desk model, open-minute basis | **0.1482** |
| World mid price | 0.1450 |
| Edge Desk model, no basis | 0.1736 |
| Always 0.5 | 0.2500 |

Phoenix traded on average $71 above World's Chainlink open price (sd $34, n = 625). The claim is that the
model is **level with World, not better**: World's mid is 0.003 ahead, inside the 0.01 gap we treat as
noise, and no significance is claimed. On the first 36 markets the model was 0.003 ahead instead.

```bash
pnpm --filter @edge-desk/recorder world-calibration --in fixtures/world-history --basis=open --no-write
pnpm --filter @edge-desk/recorder world-calibration --in fixtures/world-history --no-write   # no basis
```

**Market-making simulation** ([spec 017](specs/017-world-liquidity-desk/spec.md)): advisory only, because
World has no public maker access.

| Measure | Result |
|---|---|
| Suggested quote width (k 0.4) | about 13¢, against World's ~20¢ |
| Simulated PnL, conservative (fills only when World's price crossed ours) | −$2,380 |
| Simulated PnL, upper bound (100% of recorded volume captured) | +$163 |

Read it as a range, not a forecast. Over 30 days the conservative case loses heavily: fills that only
happen when World's price moves through ours are adverse selection, and spread capture (+$1,252) does not
cover it. Quoting this tight is not a profitable strategy on this evidence.

```bash
pnpm --filter @edge-desk/recorder world-mm-sim --in fixtures/world-history --no-write
```

**World vs Polymarket on crypto Up/Down** (`crypto-vs-polymarket`): the same Chainlink windows on both venues,
BTC/ETH/SOL/XRP. Polymarket prices are read live and only these aggregates are kept.

| Sample | Markets | World mid Brier | Polymarket Brier | Settled differently | Buy on World when Polymarket is ≥5¢ higher |
|---|---|---|---|---|---|
| Hourly, 14 days | 1,342 | **0.150** | 0.153 | 0 | −9.9¢ ± 2.6¢ per contract (264 trades) |
| 15-minute, 3 days | 1,152 | **0.161** | 0.173 | 0 | −4.1¢ ± 1.4¢ per contract (968 trades) |

**World's crypto markets are more accurate than Polymarket's.** On 2,494 identical markets World's price
scored better on every coin in both window lengths (8 of 8), against a venue that trades about $9M on each
sample, and when the two disagreed World was usually the one that was right: copying Polymarket's price onto
World loses money. The 15-minute gap is clear (0.161 vs 0.173); the hourly gap is small (0.150 vs 0.153) and
not tested for significance. Polymarket's public history is per minute, so its price can lag World's row by
up to 60 s, which costs it a little.

The scanner uses this live: each crypto idea card shows what the same side costs on Polymarket right now
(`/api/cross-venue`, read live, never stored), and the Evidence tab shows the table above. A gap is a reason
to look, not a trade.

```bash
pnpm --filter @edge-desk/recorder crypto-vs-polymarket --interval 1h --days 14   # needs the World key
```

**Sports matching** ([spec 016](specs/016-sports-fair-value/tasks.md)): 246 of 260 open World games
matched to Polymarket, all 246 confirmed by an independent check (100% precision), plus 20 checked by hand.
Kalshi is not used: its developer agreement bars storing or sharing its data. Polymarket is read live only;
no Polymarket prices are committed.

**Book hedge** ([spec 014](specs/014-world-book-hedge/spec.md)): analytic deltas match finite differences
to about 1e-8.

The web terminal's **Evidence** tab shows the calibration and simulation results from the same data.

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

The agent guide is [skill/SKILL.md](skill/SKILL.md).

**Hosted server (by URL).** The same tools can also be served over Streamable HTTP for agents that add a
server by URL (`node apps/mcp/dist/http.js`, [spec 029](specs/029-hosted-mcp/spec.md)). Every request needs a
WorkOS AuthKit sign-in; Edge Desk stores only the user ID and daily per-tool call counts. The hosted server
leaves out `record_world_fill` and, until World permits it, `list_ideas` / `explain_idea`; the Polymarket
reference is off there too. Evaluation and ticket IDs are random per user. Runbook:
[docs/hosted-mcp.md](docs/hosted-mcp.md). Not deployed yet.

## Safety

| Guard | Value |
|---|---|
| Hard cap per ticket | $100 |
| Phoenix size caps (independent of price) | BTC 0.01 · ETH 0.2 · SOL 5 |
| Phoenix mark vs oracle divergence | quote refused above 2% |
| World ticket lifetime | about 2 minutes, re-checked on fresh data before submitting |
| World approval | always in PayBox; autonomous (non-approval) grants are not allowed |
| Transaction check | bytes decoded and compared with the ticket summary before the wallet sees them |

**World fee.** World's docs state no protocol trading fee ([docs.world.xyz/concepts/fees.md](https://docs.world.xyz/concepts/fees.md)),
so the fee is set to 0 in your local settings. PayBox may add its own platform fee, shown on its approval
screen. With the fee unset, Edge Desk treats it as unverified and suggests no stake.

**Reviews.** Every change to the money path (pricing, fees, transaction building, signing) had an
independent second review until it returned SHIP. A full security audit (Cloudflare security-audit-skill
method plus a CSO-style audit) found no critical, high or medium issues; the 6 low findings are fixed.
`pnpm audit` and gitleaks are clean, and CI Actions are pinned to commit SHAs.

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

Add World's MCP (through PayBox) to the same client so your agent can read World and pass it to Edge Desk.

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

> What is real, what is simulated, and what is unverified.

- The model is level with World on calibration, not better, on 625 markets (World's mid is 0.003 ahead).
- The market-making simulation loses money in its conservative case; it is advisory, not a strategy.
- World data from World's MCP is passed by the agent; Edge Desk labels it untrusted and cannot verify it.
- Market making is a simulation only. World offers no public way to post quotes.
- The shapes of World fills and filled positions are partly unverified: the test wallet held no live positions.
- The $100 ticket cap makes hedges of larger books partial.
- Polymarket agreement is evidence, not proof. Polymarket's own rules are not checked by code.
- World settles on Chainlink, Edge Desk reads Phoenix; the basis between them is estimated per market and varies.
- NFL stakes are withheld because a tie pays 50/50.
- A delta hedge does not remove the jump risk of a binary at settlement.

## Built during the hackathon

Everything here was written during the hackathon (2–8 Dec 2026): one spec, branch and PR per feature,
with an independent second review on the money path.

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

The `009-*` branches integrated and hardened 001–008 (signing, hand-off link, pinned markets); later
branches added the security audit fixes, the Evidence tab and supply-chain hardening. Specs are in [specs/](specs/).

**Ported code.** One commit ports pre-hackathon code ("Port from lpsmurf/polysharp"):
`packages/core/src/devig.ts` (logic unchanged, plus a new `clvPoints`) and `packages/core/src/kelly.ts`
(rewritten to be fee-aware with injected parameters), from the author's private `polysharp` repo
(Oct–Nov 2026). No other code was ported.

## Architecture

TypeScript ESM monorepo (pnpm workspaces, vitest, Biome):

```
apps/mcp        MCP server and edge CLI (prepares, never signs)
apps/web        Next.js terminal, Solflare via Wallet Standard
packages/core   pricing, edge, sizing, deltas, ledger maths (pure, no I/O)
packages/venue-world, venue-phoenix, venue-polymarket   one venue each
packages/ticket the only place venues meet; builds unsigned transactions
services/recorder, altfins-export   recorder, reports, simulations
```

| Layer | Technology |
|---|---|
| Pricing core | TypeScript, pure functions, unit-tested with vitest |
| Agent surface | `@modelcontextprotocol/server` 2.4.0 (stdio), `edge` CLI |
| Web | Next.js 16, Solflare via Wallet Standard |
| Venues | World (via World's MCP and REST), Phoenix, Polymarket (read-only) |
| CI | GitHub Actions pinned to SHAs, gitleaks, Dependabot |

Contributor rules: [AGENTS.md](AGENTS.md). Plans: [docs/PLAN.md](docs/PLAN.md), [docs/WORLD-MCP-PLAN.md](docs/WORLD-MCP-PLAN.md).
Gate: `pnpm lint && pnpm build && pnpm typecheck && pnpm test`.

## Links

- World docs: https://docs.world.xyz · Phoenix: https://phoenix.trade · Solflare: https://solflare.com
- MCP specification: https://modelcontextprotocol.io/specification
- License: [MIT](LICENSE). Recorded third-party market data is not MIT: see [NOTICE](NOTICE).
- Security: [SECURITY.md](SECURITY.md), report privately to info@hfsp.xyz.

<div align="center">
<sub>Built by <a href="https://hfsp.xyz">HFSP Labs</a> · agents prepare, humans approve</sub>
</div>
