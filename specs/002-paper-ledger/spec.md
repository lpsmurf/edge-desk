# Feature Specification: Paper ledger and model calibration

**Feature Branch**: `002-paper-ledger` (stacked on `001-world-fair-value`)
**Created**: 2026-12-02
**Status**: Draft
**Issue**: lpsmurf/edge-desk#2
**Input**: "Record every flagged idea and how it resolved, so any claim the product makes (hit rate, PnL, CLV, calibration) is backed by ledger entries. Never lose the ledger on a parse error."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Prove the pricing model is calibrated, today (Priority: P1)

Before any World data is available, a judge or the builder can see whether the Up/Down fair-value model is honest: for thousands of past 15- and 60-minute windows on BTC, ETH and SOL, the model's predicted probability that the window closes up is compared with what actually happened, using Phoenix price history.

**Why this priority**: It needs no World API key, can run on days of history immediately, and answers the judges' first question ("is the fair value any good?") with evidence instead of claims (constitution IV).

**Independent Test**: Run the calibration backtest for a date range; it prints a calibration table (predicted bucket vs realized up-rate, count per bucket) and a Brier score, and writes every evaluated point to a ledger file.

**Acceptance Scenarios**:

1. **Given** 7 days of Phoenix 1-minute candles for BTC, **When** the backtest evaluates every 60-minute window at 45, 30, 15 and 5 minutes before close, **Then** it reports per 10-point bucket the mean predicted probability, the realized up-rate and the count, plus a Brier score and the Brier score of always predicting 0.5.
2. **Given** a window whose candles have gaps, **When** evaluated, **Then** it is skipped and counted as skipped, never guessed.

---

### User Story 2 - Paper-trade live World ideas (Priority: P2)

While the scanner runs, every idea that becomes actionable opens a paper position at the World ask (plus fees). When the market resolves, the position is closed at 1 or 0, and its PnL and closing-line value are recorded.

**Why this priority**: It turns the scanner into a measured track record for the demo, but it needs live World data (API key).

**Independent Test**: With a recorded or live World feed, run the recorder for an hour; every actionable idea appears once as an open entry, and every resolved market closes its entries with outcome, PnL and CLV.

**Acceptance Scenarios**:

1. **Given** an idea that is actionable for 10 consecutive scans, **When** recorded, **Then** exactly one paper entry exists (no duplicates per market and outcome).
2. **Given** a resolved Up/Down market, **When** the recorder sees the resolution, **Then** the entry closes with payout 1 or 0, PnL = payout − entry price − fees per contract × contracts, and CLV = last World mid before close − entry price.
3. **Given** a market that resolves while the recorder was down, **When** it restarts, **Then** it resolves the open entry from World's resolution data and marks how it was resolved.

---

### User Story 3 - Report (Priority: P3)

A report command summarizes the ledger: number of entries, hit rate, total and per-entry PnL net of fees, average CLV, calibration of entries, and the Phoenix-vs-Chainlink basis observed at window opens. Every number links back to the entries behind it.

**Independent Test**: Run the report on a fixture ledger with known values and get the hand-computed numbers.

---

### Edge Cases

- Ledger file has a corrupt or truncated last line (crash mid-write): skip that line with a warning, keep every other entry, and never rewrite or truncate the file.
- Two recorder processes started by mistake: the second refuses to start (lock file).
- Market voided or resolution missing for over 24 h: entry closed as "void" with zero PnL, excluded from hit rate.
- Phoenix candle history shorter than requested: backtest reports the actual range used.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Ledger MUST be append-only JSON Lines; each line is one event (`calibration-point`, `entry-opened`, `entry-closed`, `basis-observation`) with a schema version, timestamp and source.
- **FR-002**: Reading the ledger MUST tolerate malformed lines (skip and report count) and MUST NEVER modify or truncate existing data.
- **FR-003**: Calibration backtest MUST evaluate Up/Down windows from Phoenix 1-minute candles using the same `fairYes` and `realizedVolAnnualized` functions as the live scanner, with only data available before the evaluation time (no lookahead).
- **FR-004**: Settlement in the backtest MUST approximate World's 60 s TWAP by the average of the 1-minute candle's OHLC covering the open and close instants, and say so in the output.
- **FR-005**: Paper entries MUST open at most once per market and outcome, at ask + fees, with size from the idea's suggested stake.
- **FR-006**: Entries MUST close on resolution with payout, PnL net of fees, and CLV in price points.
- **FR-007**: Report MUST compute hit rate, PnL, average CLV, Brier score and a calibration table from ledger events only.
- **FR-008**: All logic for windows, settlement, PnL, CLV, Brier and calibration MUST be pure functions in `packages/core` with unit tests; file I/O lives in `services/recorder`.

### Key Entities

- **CalibrationPoint**: asset, window start/close, evaluation time, predicted pYes, inputs (S, K, σ, τ), realized outcome.
- **PaperEntry**: idea id, market, outcome, entry time/price/fees/contracts; on close: payout, PnL, CLV, resolution source.
- **BasisObservation**: asset, time, Phoenix mark, World open price (Chainlink), difference.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A 7-day BTC/ETH/SOL backtest of 15- and 60-minute windows runs in under 2 minutes and evaluates at least 2,000 windows.
- **SC-002**: The model's Brier score on the backtest is lower than the 0.5 baseline; if it is not, the report states it plainly.
- **SC-003**: Killing the recorder mid-write and restarting loses at most the one line being written; a test proves the reader skips it.
- **SC-004**: Report numbers for a fixture ledger match hand calculation exactly.

## Assumptions

- Phoenix candles API returns at least 7 days of 1-minute history (to verify; otherwise use 5-minute candles for older data and say so).
- Phoenix price is a proxy for Chainlink; the backtest measures calibration of the model, not of the basis. The basis is measured live in US2.
- Live paper trading (US2) waits for the World API key; US1 and US3 do not.
