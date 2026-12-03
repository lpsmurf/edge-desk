# Tasks: Web terminal

- [x] T001 Scaffold Next.js App Router app in apps/web (TypeScript, Tailwind), workspace deps, `dev`/`build` scripts; CI builds it — *agent*
- [x] T002 [US1] `/api/ideas` route: runs the scan (fixture mode unless WORLD_API_KEY) and returns the JSON envelope; 5 s server cache — *agent*
- [x] T003 [US1] Scanner table page with fixture banner, net-edge-first columns, data ages, disabled trade on non-actionable rows — *agent*
- [x] T004 [US2] Idea card drawer: inputs with source/age, plain-language formula, fee breakdown, calibration bucket from `/api/calibration` (reads data/calibration.jsonl summary) — *agent*
- [ ] T005 [US3] Wallet Standard connect (Solflare first), `/api/ticket/phoenix` stub interface returning unsigned tx + summary; ticket drawer with expiry + re-quote; signAndSend via wallet — *agent* (codex-review)
- [x] T006 [US4] Leaderboard + ledger tabs (stub data until 008/002 merge) — *agent*
- [ ] T007 Design pass: React Bits/SmoothUI components, `ax lint-design apps/web`, a11y check — *agent*
- [ ] T008 Codex review of ticket/signing flow and API routes — *Codex*
