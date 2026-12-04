# World MCP features: plan for specs 011–016

**Created**: 2026-12-03 | **Deadline**: 2026-12-08 16:00 ET (target 12:00 ET) | **Base**: `009-integration` (PR #20)

## Why

World is a judge, and World ships an MCP (through PayBox). Today Edge Desk prices World markets from
fixtures because we have no World API key. World's MCP gives live markets, order books, quote history and
positions with no key. These six specs make Edge Desk the analysis layer that sits next to World's MCP:
the agent reads World through World's MCP, Edge Desk says what it is worth, and the user approves.

## What we verified on 2026-12-03 (read-only calls through PayBox)

- **Read-only World tools**: `world_search`, `world_get_events`, `world_get_markets`, `world_orderbook`,
  `world_market_prices`, `world_positions`, `world_filter_outcome_mints`.
- **Trading tools**: `world_buy_outcome` takes `credential_id`, `market_mint`, `size` (atomic USDC), and
  optional `slippage_bps` and `value_cents`. `world_change_position` adds `side` (buy/sell). `world_redeem`.
  With an approval-gated grant these return `pending_approval` and wait for the user in PayBox.
- **Live hourly BTC Up/Down** (`WXBTC60M-26DEC031300-60`): YES bid 0.709 / ask 0.920, about $10 per level.
  The spread is ~21¢, not the 4¢ our fixtures assumed.
- **BTC barrier markets**: year low below $45k / $50k, year high above $100k–$120k, above $200k in 2026.
  These are touch markets Edge Desk can't price yet.
- **Mostly sports**: Champions League, NFL, NBA, NHL, NCAA. No Solana or Ethereum events found.
- Winnings pay out in CASH; volume fields look like 1e-6 CASH units.

## The six specs

| Spec | Feature | Priority | Depends on | Model |
|---|---|---|---|---|
| [011](../specs/011-world-mcp-evaluate/spec.md) | `evaluate_world_market`: Edge Desk prices a market the agent read from World's MCP, edge after the real spread | P1 | — | agent; agent for depth-walk maths |
| [012](../specs/012-world-order-approval/spec.md) | World order prepared by Edge Desk, approved by the user in PayBox; optional Phoenix hedge in Solflare | P1 | 011 | agent; Codex review |
| [013](../specs/013-barrier-pricer/spec.md) | Price year-high / year-low / above-$X touch markets | P2 | 011 | agent |
| [014](../specs/014-world-book-hedge/spec.md) | Read World positions, compute BTC exposure, suggest a Phoenix hedge | P2 | 011, 013 | agent |
| [015](../specs/015-world-calibration/spec.md) | Is World calibrated? Model vs World quotes vs outcomes from World's own history | P3 | 011 | agent |
| [017](../specs/017-world-liquidity-desk/spec.md) | Liquidity desk: suggested tight quotes + paper market maker on recorded World data (no real quoting: World has no public maker access) | P2 | 011, 015 recordings | agent / agent |
| [016](../specs/016-sports-fair-value/spec.md) | Sports markets priced from a de-vigged bookmaker line | P3 | 011, odds key | agent |

Spec numbers start at 011 because `009-*` and `010-pitch` are already branch names.

## Order of work

1. **Thu 3 Dec**: specs (this PR). Start 011.
2. **Fri 4 Dec**: finish 011, build 012. Codex review of 012.
3. **Sat 5 Dec**: 013 (maths, agent) and 015 in parallel worktrees.
4. **Sun 6 Dec**: 014. 016 only if an odds key is in hand.
5. **Mon 7 Dec**: demo recording on live World data, README and PLAN.md facts, cso / security review.
6. **Tue 8 Dec**: go public, submit by 12:00 ET.

Cut line: 011 and 012 are the demo. 013 is the strongest "new edge" story. 014–016 drop in that order if time runs out.

## Decisions (2026-12-03)

1. **Constitution V**: amendment approved by the user; ratified as v1.1.0 (approval-gated submit only).
2. **Prices for 016**: Polymarket and Kalshi public data as the main free reference (no key); The Odds API free tier optional, after a written retention check (Gate VI).
3. **Barrier rules for 013**: World's MCP returns them. Continuous touch on Chainlink BTC/USD during 2026.

## Fixed limits

- Edge Desk never calls `world_buy_outcome`, `world_change_position` or `world_redeem` itself, and never
  holds a PayBox credential. The MCP server has no PayBox connection; World data reaches it only as input
  that the agent passes in.
- The build agent builds and tests up to the approval step. In the demo the World buy runs in the
  user's own session, and the user approves it in PayBox.
