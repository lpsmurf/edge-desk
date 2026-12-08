# Tasks: Is World calibrated?

- [x] T001 Backfill (done 2026-12-03: 36 markets; extended 2026-12-08 to 625 markets over 30 days with `world-backfill` from World's REST API; 5-minute rows, in `services/recorder/fixtures/world-history/`, committed so the report is reproducible; `data/` is gitignored): `world_market_prices` returns minute-by-minute top-of-book (bid/ask/qty, both sides) for already-closed markets (verified 2026-12-03 on `WXBTC60M-26DEC031500-60`, 60 rows). Save the last ≥ 30 settled hourly BTC markets plus their outcomes (`world_get_markets` result) into `data/world-mcp/history/` from read-only reads; no 30-hour wait — *agent*
- [x] T002 [US1] recorder `world-calibration --in data/world-mcp/history`: join with Phoenix candles, model fair value per minute — *agent*
- [x] T003 [US1] core: Brier for model vs World mid, reliability buckets, CLV check (reuse `ledger/calibration.ts`); tests — *agent*
- [x] T004 [US1] web calibration page "vs World" column (only when N ≥ 30) (Evidence tab, `/api/world-calibration`) — *agent*
