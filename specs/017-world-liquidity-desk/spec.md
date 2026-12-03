# Feature Specification: World liquidity desk (quote advisor + paper market maker)

**Feature Branch**: `017-world-liquidity-desk` | **Created**: 2026-12-03 | **Status**: Draft | **Depends on**: 011, 015 (recordings)

**Input**: "World's volume and liquidity are thin. Show what tighter, fair-value-based quotes would look like and whether a market maker would make or lose money, as evidence for World."

## Context (verified 2026-12-03)
- World's public docs describe a taker flow: the counterparty is World's Liquidity Provider, and `GET /order`
  returns a transaction to sign. No public way to post resting quotes, no maker program, no maker/taker
  schedule found ([flow of funds](https://docs.world.xyz/concepts/flow-of-funds.md), [orderbook](https://docs.world.xyz/api/markets/market-orderbook.md)).
- Live books: ~$10 per side; hourly BTC spread 21–29¢.
- World's LP quotes look formula-driven: YES ask = 1 − NO bid, spread ≈ 29¢ near 50/50 and narrowing toward 0 or 1 (minute history of `WXBTC60M-26DEC031500-60`). History of closed markets is available, so the simulation can backfill.
- So real quoting needs LP access arranged with World. This spec is advisory and simulated only.

## Out of scope
- Any trade made to create volume (wash trading or self-trading). Never.
- Placing real quotes. Revisit only if World grants LP access, under constitution V (per-order approval).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Suggested two-sided quotes (Priority: P1)
For a World market, `suggest_world_quotes` returns a bid and ask around Edge Desk's fair value: half-spread
from volatility and time to close, skewed by a given inventory, widened near settlement, with capital needed
and worst-case loss for one hour. Shown next to World's live quotes ("World 42/71, Edge Desk 54/58").

**Independent Test**: For fixed inputs, quotes are symmetric around fair with zero inventory, skew in the
right direction with inventory, widen as τ → TWAP window, and never cross.

### User Story 2 - Paper market maker on recorded World data (Priority: P1)
Replay recorded hourly BTC markets: our quotes rest; a recorded World trade or quote crossing them counts as
a fill (conservative fill rule); positions settle at the real outcome. Report PnL, fills, inventory, adverse
selection, and the spread we'd have offered vs World's, per market and in total, written to the ledger.

**Why this priority**: It is evidence World can use: "here is how tight the book could be, and what it
costs to provide that". It is also the honest answer on whether it's profitable.

**Independent Test**: Deterministic on recorded files; each simulated fill links to the recorded quote that triggered it.

### Edge Cases
- No recorded trades (volume 0) → fills only from quote crosses, stated as such.
- Market closes with inventory → settled at outcome, counted in PnL.

## Requirements *(mandatory)*
- **FR-001**: Quote maths pure in `packages/core/quotes.ts`; simulation in `services/recorder` (labelled "simulation, recorded World data").
- **FR-002**: No order placement code. No PayBox or World trading tool calls.
- **FR-003**: Every result carries data range, recording times and the fill rule used (constitution II, IV).

## Success Criteria *(mandatory)*
- **SC-001**: Quote tests pass (symmetry, skew, widening, never crossed).
- **SC-002**: Simulation over ≥ 24 recorded hourly markets reproducible from files.

## Assumptions
- Recording from spec 015 T001 supplies the hourly books; fill realism is limited because World's book is top of book only.
