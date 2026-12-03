# Feature Specification: altFINS signal cards with a measured record

**Feature Branch**: `007-altfins-cards` (stacked on `001-world-fair-value`) | **Created**: 2026-12-02 | **Status**: Draft | **Issue**: lpsmurf/edge-desk#5

## User Scenarios & Testing *(mandatory)*

### User Story 1 - See what an altFINS signal has actually been worth (Priority: P1)
For each altFINS signal type (e.g. "Fresh Bullish Momentum (MACD Crossover)") on assets that trade on Phoenix, the trader sees a card: how many times it fired, the average forward return after 1 h, 4 h and 24 h in the signal's direction, net of Phoenix taker fees, and how that compares with entering at random times in the same asset and period. A plain verdict says "beat random", "no better than random" or "worse than random".

**Why this priority**: The owner's own backtests showed altFINS preset rules losing to costs intraday. Showing signals with their measured record (not as promises) is honest and fits the product's "skill or noise" idea (constitution IV).

**Independent Test**: For a fixture signal file and a fixture price series, the card numbers match a hand calculation, and a fixed seed reproduces the random control.

### User Story 2 - Latest signals as ideas (Priority: P2)
The newest signals for Phoenix assets are listed with their card's verdict next to them; a signal whose type is "no better than random" is shown greyed and is never proposed as a trade.

### Edge Cases
- Signal asset not listed on Phoenix: excluded and counted.
- Price history missing around a signal: that signal is skipped and counted.
- Fewer than 30 signals of a type on an asset: verdict "not enough signals".

## Requirements *(mandatory)*
- **FR-001**: Signals are read from a local JSONL path (`ALTFINS_SIGNALS`, default `~/dev/projects/altfins-bots/user_data/data/altfins_signals/signals.jsonl`); raw signals are NOT committed to this repo (altFINS terms unverified).
- **FR-002**: Forward returns use Phoenix candles (1 h timeframe for history older than the 1 m depth), direction-signed (BULLISH long, BEARISH short), net of 2× taker fee.
- **FR-003**: Random control: same asset, same direction, same horizon, entry times uniform over the signal type's active period; percentile of the real mean among ≥ 1,000 control means; seeded.
- **FR-004**: Pure statistics in `packages/core`, I/O in `services/altfins-export`.
- **FR-005**: Output JSON cards (schema documented) consumed by the web terminal and MCP.

## Success Criteria *(mandatory)*
- **SC-001**: Cards for all signal types on Phoenix assets build in under 2 minutes from the local file.
- **SC-002**: Same inputs and seed → identical output.
- **SC-003**: The report states the data period and how many signals were excluded and why.

## Assumptions
- Local signal snapshot covers 22 Sep – 26 Oct 2026 (39,531 signals); the live recorder runs on the homelab and can refresh it later.
- Phoenix 1 h candles reach back to September 2026 (to verify; if not, the period is cut to what's available and stated).
