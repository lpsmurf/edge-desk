# Tasks: Copy-trader leaderboard

- [ ] T001 [US2] venue-phoenix `traders.ts`: discover authorities active in last N days (Phoenix program signatures via RPC → signer authorities, de-duplicated, rate-limited, cached to data/); `getTraderFills(authority, fromMs)` paging `getTraderTradesHistory`; `getOpenPositions(authority)` — *agent*
- [ ] T002 [US1] core `copy/roundtrips.ts`: FIFO round-trip reconstruction from fills, partial closes, fees, liquidation flag; tests — *agent*
- [ ] T003 [US1] core `copy/skill.ts`: seeded random-entry control, percentile, verdict; synthetic false-positive test (≤ 10%) — *agent*
- [ ] T004 [US1] services `leaderboard` runner: `pnpm --filter @edge-desk/recorder leaderboard --days 14 --min-trades 15 --sims 1000 [--json]` — *agent*
- [ ] T005 [US3] copy-ticket hook (after spec 003 lands) — *agent*
- [ ] T006 Codex review of skill.ts statistics — *Codex*
