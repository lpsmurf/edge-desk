# Tasks: Hedge a World book on Phoenix

- [x] T001 Record a `world_positions` + `world_filter_outcome_mints` fixture (read-only) — *agent* — recorded 2026-12-03 for a wallet with no positions (`fixtures/mcp/positions/world_positions.empty.json`): the filled `positions`/`items` row shape is **unverified**, so `world_book_exposure` takes a normalized positions list and reads only address, as_of and coverage from the raw payload
- [x] T002 [US1] core `book-delta.ts`: per-position delta (analytic for Up/Down and barrier, finite difference fallback), net delta, hedge size by Phoenix lot; tests (SC-001) — *agent*
- [x] T003 [US1] venue-world positions parser (untrusted input, validated) — *agent*
- [x] T004 [US1] mcp tool `world_book_exposure` → optional `prepare_ticket` for the hedge — *agent*
- [x] T005 Codex review of `book-delta.ts` — *Codex*
