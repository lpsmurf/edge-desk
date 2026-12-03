# Feature Specification: Is World calibrated? Model vs market vs outcome

**Feature Branch**: `015-world-calibration` | **Created**: 2026-12-03 | **Status**: Draft | **Depends on**: 011

**Input**: "Use World's own quote history to compare our model, World's price and the real outcome; measure whether the model beat World's later prices."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A calibration table on real World prices (Priority: P1)
The recorder takes settled hourly BTC Up/Down markets, their minute quote history from `world_market_prices`
(saved from MCP reads), Phoenix candles for the same minutes, and the outcome. It produces, per probability
bucket: World's mid, the model's fair value, and the actual hit rate, with Brier scores for both.

**Why this priority**: Today our calibration uses 8,043 backtest points against a synthetic price. Scoring
against World's real quotes is the honest answer to "does Edge Desk know something World doesn't?".

**Independent Test**: On a recorded set of settled markets, Brier and bucket counts are reproducible and every row links to its ledger entries.

**Acceptance Scenarios**:
1. **Given** ≥ 30 settled markets recorded, **When** the report runs, **Then** it shows Brier (model), Brier (World mid), and a reliability table, labelled "recorded World quotes, N markets, dates".
2. **Given** fewer than 30 markets, **Then** the report shows the numbers with "small sample" and no claim.
3. **Given** model vs World differ by ≥ 5¢ at a minute, **Then** a "closing line" check shows whether World's later price moved toward the model (CLV).

### Edge Cases
- Gaps in quote history → those minutes skipped and counted.
- Markets where the spread is > 20¢ → mid flagged as unreliable; scored separately.

## Requirements *(mandatory)*
- **FR-001**: Quote histories come only from saved World MCP reads (passed in as files); the recorder does not call PayBox.
- **FR-002**: Scoring is pure in `packages/core` (reuse existing calibration code); results go to the ledger (constitution IV).
- **FR-003**: The web calibration page adds a "vs World" column only when the sample has ≥ 30 markets.

## Success Criteria *(mandatory)*
- **SC-001**: Report reproducible from the saved files (tested).
- **SC-002**: Every number in the report links to ledger entries.

## Assumptions
- `world_market_prices` keeps history for settled markets (verified for minute resolution on a live market; to verify for settled ones).
- History for settled markets is available from `world_market_prices` (verified 2026-12-03), so 30+ markets can be backfilled in one session.
