# Feature Specification: Price BTC barrier (touch) markets

**Feature Branch**: `013-barrier-pricer` | **Created**: 2026-12-03 | **Status**: Draft | **Depends on**: 011

**Input**: "Price World's BTC year-high / year-low / above-$X markets from Phoenix data, as a new market type for `evaluate_world_market` and the scanner."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Fair value for "BTC year low below $45k" style markets (Priority: P1)
`evaluate_world_market` recognises barrier markets (year low below B, year high above B, price above B at a
date) and returns a fair probability from a touch model, with the same depth-walked edge as spec 011.

**Why this priority**: These are World's biggest crypto markets by open interest, and nobody prices them
from perp data. It is new edge, not a re-skin of the Up/Down scanner.

**Independent Test**: Against Monte Carlo simulation of the same model (100k paths, fixed seed) the closed
form agrees within 0.5 percentage points for 20 parameter sets; already-touched barriers return 1 (or 0) exactly.

**Acceptance Scenarios**:
1. **Given** "2026 low below $45k", spot $51,987, 28 days left, year-to-date low above $45k, **When** evaluated, **Then** fair YES comes from the touch probability with the long-horizon volatility, with the volatility source and window shown.
2. **Given** the year-to-date low already below the barrier, **When** evaluated, **Then** fair YES = 1 and the verdict says "already touched; check settlement".
3. **Given** "BTC above $200k on Dec 31", **When** evaluated, **Then** it is priced as a terminal (not touch) probability.

### Edge Cases
- Settlement on daily closes rather than any touch → discrete-monitoring correction applied, stated in the output.
- Year-to-date high/low unknown (history shorter than year to date) → "needs YTD extreme" input; not priced from partial history.
- Very far barriers (fair < 0.5¢) → shown as "≈0", no edge claimed, because fees dominate.

## Requirements *(mandatory)*
- **FR-001**: Touch probability for a driftless price (log drift −σ²/2) MUST use the reflection-principle closed form for a lower barrier and an upper barrier; terminal markets use the log-normal CDF. Pure, in `packages/core/barrier.ts`.
- **FR-002**: Volatility for horizons over 1 day MUST use a long window (e.g. 14 days of hourly Phoenix candles, annualised), not the 120-minute Up/Down window. Window and value shown.
- **FR-003**: The settlement rule MUST be parsed from World market data (`rulesPrimary` / `rulesSecondary`). Verified 2026-12-03 for `WXBTCYR-26LOW-B45K`: YES if Chainlink on-chain BTC/USD trades below the threshold at any point during 2026 (continuous touch, not daily close). Markets whose rules don't parse are unsupported.
- **FR-004**: Year-to-date extreme MUST be an explicit input with source and time (World market metadata, a public price API, or user-confirmed), never inferred from 14 days of candles.
- **FR-005**: Discrete monitoring correction (barrier shift by 0.5826·σ·√Δt) when settlement uses periodic closes.
- **FR-006**: The orchestrator writes the maths; Codex reviews it.

## Success Criteria *(mandatory)*
- **SC-001**: Closed form vs seeded Monte Carlo within 0.5 pp on 20 cases (tested).
- **SC-002**: All 2026-12-03 recorded BTC barrier markets get a fair value or a named reason.

## Assumptions
- Phoenix BTC perp mark ≈ the settlement index; basis measured and shown as in spec 001.
- Zero drift is a modelling choice and is stated in the output.
