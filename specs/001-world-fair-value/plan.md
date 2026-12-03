# Implementation Plan: World fair-value scanner

**Branch**: `001-world-fair-value` | **Date**: 2026-12-02 | **Spec**: [spec.md](spec.md) | **Issue**: lpsmurf/edge-desk#1

## Summary

A scanner that lists live World prediction markets with a fair probability, the World price and the net
edge after all fees. Crypto Up/Down markets are priced from the Phoenix perp mark price and realized
volatility with a driftless log-normal model adjusted for World's 60-second TWAP settlement; sports Match
Result markets are priced from a de-vigged bookmaker line. All math is pure (`packages/core`); venue
I/O lives in `venue-world` and `venue-phoenix`; a small runner in `services/recorder` assembles ideas.

## Technical Context

**Language/Version**: TypeScript 5.9, Node 22, ESM (NodeNext)
**Primary Dependencies**: `@ellipsis-labs/rise` 0.11.1 (Phoenix, already wrapped read-only), native `fetch` for World REST, `vitest`
**Storage**: none in this spec (ledger is spec 002); fixtures in `packages/venue-world/fixtures/`
**Testing**: vitest unit tests for all `core` functions; venue normalisers tested against recorded fixtures; one opt-in live smoke script per venue (`pnpm --filter … spike`), never in CI
**Target Platform**: Node server (Mac Mini / homelab) and the Next.js server routes in spec 005
**Project Type**: monorepo library packages + a runner
**Performance Goals**: full scan of all supported Up/Down markets in < 2 s; refresh every 5 s (SC-001)
**Constraints**: World API key server-side only; respect Phoenix/World rate limits (one batched read per venue per refresh); no transaction building (FR-011)
**Scale/Scope**: ~10–20 live Up/Down markets, up to ~50 sports markets

## Model (the part that needs care)

**Up/Down fair value.** YES pays if settlement close ≥ settlement open. Both are Chainlink 60 s TWAPs.

- Inputs: reference price `S` (Phoenix mark of the same asset), open price `K` (from World market metadata,
  1e-11 USD units), seconds remaining `τ`, annualized volatility `σ`, TWAP window `w = 60 s`.
- Effective variance of log(close/S): `v = σ²·max(τ − w, 0) + σ²·min(τ, w)/3` (an arithmetic average over
  the last `w` seconds has about one third of the variance of a point price over that span), all in years.
- `P(YES) = Φ( ln(S/K) / √v − √v/2 )`; when `v → 0`, `P = 1` if `S ≥ K` else `0` (ties go to YES).
- Basis: Phoenix mark vs Chainlink price may differ; add a configurable basis `b` (default 0) and measure it
  during the recorded run (spec 002). Inside the last `w` seconds the market is marked not actionable.
- `σ`: close-to-close realized volatility of 1-minute Phoenix candles over the last 120 minutes, annualized
  (√(minutes per year)). If 1-minute candles aren't available, use the finest timeframe the API offers and
  document it. Floor at 10% to avoid absurd certainty in flat minutes.

**Sports fair value.** Proportional de-vig of the bookmaker's decimal odds (ported from `polysharp`), with
a 3-way → 2-way fold only where the World market is 2-way.

**Fees and edge.** For buying an outcome at ask `p` with `c` contracts:
- World platform fee (ours, optional): `k·p·(1−p)·c`, `k = platformFeeScale/1000`.
- World protocol fee: parameter until confirmed from a real `/order` quote (default 0, flagged "unverified"
  in the idea's fee breakdown).
- Slippage: from walking the World orderbook for the suggested size; if depth is unknown, a flat parameter.
- `netEdge = pFair − p − feesPerContract − slippagePerContract`, shown per side (buy YES / buy NO).

**Sizing.** Fractional Kelly on the fee-adjusted price `p' = p + feesPerContract`:
`f* = (pFair − p') / (1 − p')`, times fraction (default 0.25), capped by max stake and max bankroll share.

## Constitution Check

| Principle | How this plan complies |
|---|---|
| I Non-custodial | No transactions, no keys (FR-011). |
| II Sourced numbers | Every `Input` carries `source` + `fetchedAt`; freshness limits per source (Phoenix 10 s, World quote 5 s, bookmaker 60 s). |
| III Net edge | Ideas expose fee breakdown and `netEdge`; UI and JSON never show gross edge alone. |
| IV Ledger-backed claims | No performance claims in this spec; calibration (SC-004) is measured in spec 002. |
| V Agents prepare | Output is data only. |
| VI Pure core | Model, fees, edge, sizing in `packages/core`; venues do I/O only. |

Gate: **pass**.

## Project Structure

### Documentation (this feature)

```text
specs/001-world-fair-value/
├── spec.md
├── plan.md            # this file
├── research.md        # decisions and open questions
├── data-model.md      # entities and fields
├── contracts/idea.schema.json
├── checklists/requirements.md
└── tasks.md
```

### Source Code

```text
packages/core/src/
├── money.ts                 # exists
├── normal.ts                # Φ (standard normal CDF)
├── updown.ts                # P(YES) for Up/Down with TWAP adjustment
├── volatility.ts            # realized vol from candles
├── devig.ts                 # ported from polysharp
├── kelly.ts                 # ported from polysharp, params injected, fee-aware
├── fees.ts                  # World platform/protocol fee, Phoenix taker fee
├── edge.ts                  # buildIdeas(market, quote, fairValue, params) → Idea[]
├── freshness.ts             # stale checks
└── types.ts                 # Market, Quote, Input, FairValue, Idea (see data-model.md)
packages/venue-world/src/
├── client.ts                # events/markets/orderbook REST, x-api-key from env
├── normalise.ts             # World JSON → core types (1e-11 USD prices, mints)
└── fixtures/                # recorded/hand-built responses shaped like docs
packages/venue-phoenix/src/
└── client.ts                # exists; add 1m candles if needed
services/recorder/src/
└── scan.ts                  # one scan: fetch → fair value → ideas → JSON to stdout
```

**Structure Decision**: library-first monorepo as in docs/PLAN.md; `services/recorder/src/scan.ts` is the
runner for this spec and becomes the recorder loop in spec 002.

## Complexity Tracking

None.
