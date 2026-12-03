# Implementation Plan: Evaluate a World market read through World's MCP

**Branch**: `011-world-mcp-evaluate` | **Date**: 2026-12-03 | **Spec**: [spec.md](spec.md)

## Summary
A new MCP tool `evaluate_world_market` and CLI command `edge evaluate`. the agent passes in what it read from
World's MCP (market, order book, read time). Edge Desk validates it, fetches Phoenix mark and volatility
itself, prices the market with the existing Up/Down model, walks the order book for the stake, applies
fees, and returns an evaluation with sources and ages.

## Technical Context
**Language**: TypeScript 5.9, Node 22, ESM | **Validation**: zod (already used in `apps/mcp`) | **Tests**: vitest
**Constraints**: no PayBox or World network calls from Edge Desk (FR-009); pure maths in `core` (constitution VI)

## Constitution check
- I (non-custodial): no keys, no credentials. ✔
- II (source + time): World values labelled "World MCP (via PayBox), read_at, passed by agent". ✔
- III (after costs): depth-walked fill + fee list. ✔
- V (agents prepare): read-only tool; no ticket here (that is 012). ✔
- VI (pure core): `core/depth.ts` pure; parser in `venue-world`. ✔

## Design
1. **`packages/venue-world/src/mcp-snapshot.ts`**: zod schema + `parseWorldMcpSnapshot(input)` →
   `WorldMarketSnapshot`. Accepts the shapes recorded on 2026-12-03 (prices as 0–1 decimals or strings;
   open price as "price to beat" USD or `metadata.open_price` 1e-11). Checks ticker/mint/close-time
   consistency, caps array lengths (≤ 200 levels per side) and string lengths. Fails closed with a named reason.
2. **`packages/core/src/depth.ts`**: `walkBook(levels, stakeUsd)` → `{ filledUsd, contracts, avgPrice, unfilledUsd }`
   for buying YES (asks on YES) or NO (asks on NO; or 1 − YES bids when the book is one-sided). Pure, tested.
3. **`packages/core/src/evaluate.ts`**: combine `fairYes`, `walkBook`, `feeBreakdown`, `kelly`,
   `freshness` → `Evaluation` with verdict: `edge-yes | edge-no | no-edge | stale | not-actionable | unsupported | no-liquidity`.
4. **`apps/mcp/src/handlers.ts`**: `evaluate_world_market` handler: parse → fetch Phoenix (existing
   `venue-phoenix` fresh reads) → `evaluate` → format. Register in `server.ts`. Evaluation gets an id and a
   hash of its inputs (spec 012 uses them).
5. **`apps/mcp/src/cli.ts`**: `edge evaluate --world-json <file|->`.
6. **Recorder (US2)**: `services/recorder` command `world-snapshot --in <file>` saves a validated snapshot to
   `data/world-mcp/<ticker>-<read_at>.json`; web reads the latest and labels it "recorded".
7. **Skill text**: `skills/edge-desk/SKILL.md` gets a "With World's MCP" section: which World tools to call,
   in what order, and to pass `read_at`.

## Verified shapes (2026-12-03 recordings)
- `world_orderbook` returns **top of book only** per side: `{ bid, ask, bidQty, askQty, slotId, ts }` or
  `null`, plus `yesMint`/`noMint`/`status`. Quantities are contracts (≈ $10 notional per side observed).
  So the "depth walk" fills at most `askQty` at `ask`; anything beyond is reported unfillable.
- `world_get_markets` returns `metadata.open_price` (1e-11 USD) for Up/Down, `rulesPrimary`/`rulesSecondary`
  templates with tokens (source, threshold, open/close time), and `yesSubTitle` "Price to beat: $X".
- Barrier markets state the rule: "trades below $45,000 at any point during 2026", Chainlink on-chain BTC/USD.

## Fixtures
`packages/venue-world/fixtures/mcp/` gets the 2026-12-03 recordings: `WXBTC60M-26DEC031300-60` market,
order book and prices; `WXBTCYR-26LOW-B45K` market (used by 013). Recorded by hand from read-only calls.

## Risks
- MCP output shape changes → parser fails closed; fixtures make the change visible.
- Agent passes an old payload as fresh → we cannot verify `read_at`; the output always says "passed by agent".
