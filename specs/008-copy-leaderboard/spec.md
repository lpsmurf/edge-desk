# Feature Specification: Copy-trader leaderboard (skill vs luck)

**Feature Branch**: `008-copy-leaderboard` (stacked on `001-world-fair-value`) | **Created**: 2026-12-02 | **Status**: Draft | **Issue**: lpsmurf/edge-desk#6

## User Scenarios & Testing *(mandatory)*

### User Story 1 - See which Phoenix traders show skill, not luck (Priority: P1)
A trader opens the leaderboard and sees active Phoenix traders ranked by a skill score: how their realized trades compare with thousands of random trades in the same markets, same holding times and same sizes over the same period. Each row shows trades, net PnL after fees, win rate, the skill percentile, and a plain verdict ("likely skill", "can't tell", "likely luck").

**Why this priority**: Copy trading is a judges' theme, and the usual leaderboards rank by PnL, which rewards lucky leverage. Ranking against a random-entry control is the product's core idea ("skill or noise before you sign") applied to people.

**Independent Test**: For a trader with known fills (fixture), the score is reproducible with a fixed seed, and a synthetic trader whose entries are random scores near the 50th percentile on average.

**Acceptance Scenarios**:
1. **Given** a trader with 40 closed round trips in 14 days, **When** scored, **Then** the row shows net PnL, win rate, skill percentile from ≥ 1,000 random-control simulations, and a verdict.
2. **Given** a trader with fewer than 15 closed round trips, **When** listed, **Then** the verdict is "not enough trades" and they are ranked below scored traders.
3. **Given** synthetic random-entry traders, **When** scored, **Then** fewer than 10% are labelled "likely skill" (false-positive check).

### User Story 2 - Discover active traders (Priority: P1)
The system finds traders active on Phoenix in the last N days from public data, without any login.

**Independent Test**: Discovery returns at least 50 distinct trader authorities with ≥ 1 fill in the last 7 days.

### User Story 3 - Copy a trader's open position (Priority: P2)
From a trader's row, the user sees that trader's current open positions and can prepare a proportional copy order (via spec 003's unsigned order builder) to sign in Solflare.

### Edge Cases
- Trader with open positions only (no closed trips): listed as "no closed trades".
- Liquidations: counted as closed trades at the liquidation price, flagged.
- Funding payments: included in net PnL when the API provides them; otherwise stated as excluded.
- Wash-like self-trades: excluded if detectable; otherwise noted.

## Requirements *(mandatory)*
- **FR-001**: Fills MUST come from Phoenix public endpoints (`getTraderTradesHistory`, `getTraderPnl`, `getTraderStateSnapshot`) and Solana RPC for discovery; no auth.
- **FR-002**: Round trips MUST be reconstructed from fills (FIFO per market, partial closes supported), net of fees.
- **FR-003**: The random control MUST draw, for each real round trip, a random entry time in the scoring period with the same market, side distribution, holding time and notional, priced from Phoenix 1-minute candles, with fees; skill percentile = share of simulated total PnL below the real total PnL.
- **FR-004**: Verdict thresholds: ≥ 0.95 "likely-skill", ≥ 0.75 "maybe-skill", > 0.25 "cant-tell", otherwise "likely-luck"; fewer than 15 round trips → "not-enough-trades". Tested, including a ≤ 10% false-positive check on random traders (measured 6%).
- **FR-005**: Scoring is pure in `packages/core` (seeded RNG), data access in `venue-phoenix`, the runner in `services/`.
- **FR-006**: Every number shows its data range and fetch time (constitution II).

## Success Criteria *(mandatory)*
- **SC-001**: Leaderboard for ≥ 50 traders over 14 days builds in under 3 minutes.
- **SC-002**: False-positive rate on synthetic random traders ≤ 10% at the "likely skill" threshold (tested).
- **SC-003**: Same inputs and seed give identical scores.

## Assumptions
- Phoenix keeps ≥ 14 days of 1-minute candles (verified) and full per-trader fill history (to verify depth).
- Public RPC rate limits allow discovery; Helius free plan from the hackathon page if not.
