# Tasks: Sports markets priced from a bookmaker line

- [x] T001 Pick odds provider and get key (user); data-retention terms checked (Gate VI) — *User*. No key needed: Polymarket public data (terms in `packages/venue-polymarket/README.md`); Kalshi dropped (Developer Agreement).
- [x] T002 [US1] server-side odds client — done as read-only `packages/venue-polymarket` (no key)
- [x] T003 [US1] core match scoring (teams alias table, kickoff window, league); precision test on 50 recorded World markets (SC-001) — live run 2026-12-04: 246 of 260 open recorded World games matched, 246/246 pass the independent check (labels in `packages/venue-world/fixtures/mcp/sports/match-labels.json`)
- [x] T004 [US1] wire sports type into `evaluate.ts` using `core/devig.ts` — `core/sports/evaluate.ts`, `evaluate_world_market` sports branch (pass `event`)
- [x] T005 Drop decision on Sun 6 Dec if no key — *User*. Obsolete: no key needed.
