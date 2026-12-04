# Tasks: Price BTC barrier (touch) markets

- [ ] T001 Confirm settlement rules for the WXBTCYR series (index, touch vs close, end time) from World MCP data or world.xyz — *User / agent*
- [x] T002 [US1] core `barrier.ts`: lower/upper touch closed form, terminal probability, discrete-monitoring shift, already-touched; seeded Monte Carlo test (SC-001) — *agent*
- [x] T003 [US1] long-window volatility (14 d hourly Phoenix candles) in `core/volatility.ts` + venue-phoenix fetch — *agent*
- [x] T004 [US1] YTD extreme input (source + time) and market-type detection in `mcp-snapshot.ts` — *agent*
- [x] T005 [US1] wire into `evaluate.ts` (spec 011) — *agent*
- [ ] T006 Codex review of `barrier.ts` — *Codex*
