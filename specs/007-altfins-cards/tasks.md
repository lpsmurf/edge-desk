# Tasks: altFINS signal cards

- [x] T001 core `signals/forward.ts`: direction-signed forward returns net of fees at horizons; random-entry control and percentile (reuse mulberry32 approach); verdicts; tests incl. hand values and determinism — *agent*
- [x] T002 services/altfins-export: parse signals.jsonl (tolerant), map symbols to Phoenix markets, fetch candles per asset via getCandlesRange (1h), build cards JSON + table; `pnpm --filter @edge-desk/altfins-export cards [--json]` — *agent*
- [ ] T003 Codex review of forward.ts statistics and parsing robustness — *Codex*
