# Tasks: World fair-value scanner

**Input**: [plan.md](plan.md), [data-model.md](data-model.md), [contracts/idea.schema.json](contracts/idea.schema.json)
**Format**: `[ID] [P?] [Story] Description` — `[P]` = can run in parallel (different files, no dependency).
**Owner** column hints which agent takes it (see docs/PLAN.md §8).

## Phase 1: Setup

- [x] T001 Add `packages/core/src/types.ts` with `Input`, `Market`, `Quote`, `FairValue`, `FeeBreakdown`, `Idea` exactly as in data-model.md — *agent (orchestrator)*

## Phase 2: Foundational (blocks all stories)

- [x] T002 [P] Port from `polysharp` in ONE commit labelled "Port from lpsmurf/polysharp": `devig.ts` as-is, `kelly.ts` with bankroll/fraction/caps as parameters (no config import); rewrite their tests in vitest; list the port in README "Built during the hackathon" — *agent implementer*
- [x] T003 [P] `packages/core/src/normal.ts`: standard normal CDF (Abramowitz–Stegun 7.1.26 or erf-based), tests against known values to 1e-6 — *agent implementer*
- [x] T004 [P] `packages/core/src/freshness.ts`: `isStale(input, now, limits)` and per-source limits (Phoenix 10 s, World 5 s, bookmaker 60 s) — *agent implementer*
- [x] T005 [P] `packages/core/src/fees.ts`: World platform fee `k·p·(1−p)`, protocol fee parameter with `unverified` flag, per-contract breakdown — *agent implementer* — **codex-review**

## Phase 3: User Story 1 — crypto Up/Down (P1) 🎯 MVP

- [x] T006 [P] [US1] `packages/core/src/volatility.ts`: annualized realized vol from candle closes, 10% floor, ignores the partial last candle; tests — *agent implementer*
- [x] T007 [US1] `packages/core/src/updown.ts`: `fairYes({ S, K, tauSec, sigma, twapSec = 60, basis = 0 })` per plan.md model; tests: S=K mid-window ≈ 0.5 − small; ties at expiry → 1; S≫K → ~1; v→0 limits; τ<w uses w-variance only — depends T003 — *agent implementer*
- [x] T008 [US1] `packages/core/src/edge.ts`: `buildIdeas(market, quotes, fairValue, params, now)` → `Idea[]` for buy YES / buy NO with all `reason` codes; validate output against `contracts/idea.schema.json` in tests — depends T001, T002, T004, T005, T007 — *agent implementer*
- [x] T009 [P] [US1] `packages/venue-world/src/client.ts` + `normalise.ts`: list active events by series (`withNestedMarkets=true`), orderbook per outcome mint, `x-api-key` from env, prices 1e-11 USD → USD; fixtures in `src/fixtures/` shaped like docs examples; tests on fixtures only — *agent implementer*
- [x] T010 [P] [US1] `packages/venue-phoenix`: add `getRecentCandles(symbol, "1m", 120)` support (confirm timeframe; document fallback) — *agent implementer*
- [x] T011 [US1] `services/recorder/src/scan.ts`: one scan → JSON ideas to stdout; `--fixtures` flag runs without a World key; `pnpm --filter @edge-desk/recorder scan` — depends T008–T010 — *agent implementer*

**Checkpoint**: with fixtures, `scan --fixtures` prints schema-valid ideas; with a World key, it prints live ideas.

## Phase 4: User Story 2 — sports Match Result (P2)

- [ ] T012 [US2] Port `oddspapi-provider` behind a `FairValueProvider` port; fixture-based tests — *agent implementer*
- [ ] T013 [US2] Match World match events to bookmaker fixtures (port `matcher.ts`, confidence threshold), unmatched → `reason: "no-reference"` — *agent implementer*

## Phase 5: User Story 3 — structured output (P3)

- [x] T014 [US3] Export `buildIdeas` + schema from `@edge-desk/core`; `scan --json` validates every idea against the schema before printing — *agent implementer*

## Phase 6: Polish

- [ ] T015 Codex review of fees.ts, edge.ts, updown.ts (task board, `codex-review`) — *Codex* — fees/updown/kelly done (AX 20261202-d12cc6, fixed in f76541a); edge.ts + scan queued (AX 20261202-24a360)
- [ ] T016 `qa-test` run against `main`; fix new failures — *agent qa-test*
- [ ] T017 Update README and docs/PLAN.md "verified" section with findings (protocol fee, 1m candles, depth shape) — *agent*

## Dependencies

T001 → T008; T003 → T007; T002, T004, T005, T007 → T008; T008, T009, T010 → T011 → T014.
Parallel batch A (now): T002, T003, T004, T005, T006, T009, T010. Batch B: T007. Batch C: T008. Batch D: T011, T012, T013.
