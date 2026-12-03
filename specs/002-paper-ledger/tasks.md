# Tasks: Paper ledger and model calibration

## Phase 1: Foundational
- [ ] T001 [P] core `ledger/events.ts`: event types (v1) + `parseLedger(text) → { events, skipped }` tolerant of bad lines; tests incl. truncated last line — *agent*
- [ ] T002 [P] recorder `store.ts`: append-only writer (single appendFile per event, newline-terminated), lock file, reader using parseLedger; test that existing bytes are never rewritten — *agent*

## Phase 2: US1 calibration backtest (P1) 🎯
- [ ] T003 [US1] core `ledger/windows.ts`: window enumeration, evaluation points, no-lookahead slicing of candles, TWAP-proxy settlement; tests — *agent*
- [ ] T004 [US1] core `ledger/calibration.ts`: Brier, log-loss, buckets; tests with hand values — *agent*
- [ ] T005 [US1] venue-phoenix: `getCandlesRange(symbol, "1m", fromMs, toMs)` paging through history; report how far back 1m goes — *agent*
- [x] T006 [US1] recorder `calibrate.ts` + script: `--assets BTC,ETH,SOL --days 7 --windows 15,60`; writes calibration-point events and prints the table — *agent*

## Phase 3: US2 live paper ledger (P2) — blocked on WORLD_API_KEY
- [x] T007 [US2] core `ledger/paper.ts`: open/close/void, PnL, CLV; tests — *agent*
- [x] T008 [US2] recorder `record.ts`: scan loop every 5 s, opens/closes entries, basis observations at window open — *agent*

## Phase 4: US3 report (P3)
- [x] T009 [US3] recorder `report.ts`: summary from events only; fixture-ledger test with hand-computed numbers — *agent*

## Phase 5: Polish
- [ ] T010 Codex review of windows.ts (lookahead) and paper.ts (PnL) — *Codex*
