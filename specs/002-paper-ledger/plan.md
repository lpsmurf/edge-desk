# Implementation Plan: Paper ledger and model calibration

**Branch**: `002-paper-ledger` | **Date**: 2026-12-02 | **Spec**: [spec.md](spec.md) | **Issue**: lpsmurf/edge-desk#2

## Summary
Pure functions in `packages/core/src/ledger/` for windows, settlement, calibration, PnL and CLV; an
append-only JSONL store and three commands in `services/recorder`: `calibrate` (Phoenix history backtest,
no World key needed), `record` (live scan loop writing paper entries; needs WORLD_API_KEY), `report`.

## Technical Context
TypeScript 5.9 / Node 22; no new runtime deps (node:fs appendFile with O_APPEND, a `.lock` file via
`fs.open(path, "wx")`). Ledger default path `data/ledger.jsonl` (gitignored). vitest for core and for the
reader's corrupt-line tolerance.

## Design
- **Windows**: for window length L ∈ {15, 60} min, windows start on UTC multiples of L. Evaluation points
  at fixed minutes before close (60m: 45/30/15/5; 15m: 10/5/2).
- **No lookahead**: σ from the 120 closed 1-minute candles ending at the evaluation minute; S = close of the
  candle ending at the evaluation minute; K = OHLC average of the candle starting at window open.
- **Outcome**: up iff OHLC average of the last candle before close ≥ K (TWAP proxy, FR-004).
- **Metrics**: Brier = mean((p − y)²); baseline 0.25 for p = 0.5; calibration buckets of 0.1 with count,
  mean p, realized rate; also a log-loss.
- **Events**: `{ v: 1, type, ts, ... }` one per line; reader returns `{ events, skipped }`.
- **Paper entries**: key `marketTicker:outcome`; open once; close on World resolution (status resolved +
  close/open prices) with resolution source `world`; void after 24 h without resolution.

## Constitution Check
I n/a (no tx). II every event carries ts and source. III PnL net of fees. IV this spec is the ledger.
VI pure core, I/O in recorder. **Pass.**

## Structure
packages/core/src/ledger/{windows,calibration,paper,events}.ts (+ tests);
services/recorder/src/{store,calibrate,record,report}.ts.
