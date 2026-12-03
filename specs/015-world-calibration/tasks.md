# Tasks: Is World calibrated?

- [ ] T001 Start recording now: save hourly BTC Up/Down quote histories and outcomes from read-only World MCP reads into `data/world-mcp/history/` (needs ~30 h for 30 markets) — *agent, repeated*
- [ ] T002 [US1] recorder `world-calibration --in data/world-mcp/history`: join with Phoenix candles, model fair value per minute — *agent*
- [ ] T003 [US1] core: Brier for model vs World mid, reliability buckets, CLV check (reuse `ledger/calibration.ts`); tests — *agent*
- [ ] T004 [US1] web calibration page "vs World" column (only when N ≥ 30) — *agent*
