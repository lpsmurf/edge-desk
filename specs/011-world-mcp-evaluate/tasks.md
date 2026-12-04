# Tasks: Evaluate a World market read through World's MCP

- [ ] T001 Record fixtures from read-only World MCP calls into `packages/venue-world/fixtures/mcp/` (market, orderbook, prices for `WXBTC60M-26DEC031300-60`; `WXBTCYR-26LOW-B45K`) — *agent*
- [ ] T002 [US1] venue-world `mcp-snapshot.ts`: zod schema, normalisation, consistency checks, ≥ 8 rejection tests — *agent*
- [ ] T003 [US1] core `depth.ts`: `walkBook` for YES/NO, one-sided books, partial fills; tests — *agent*
- [ ] T004 [US1] core `evaluate.ts`: fair value + depth + fees + Kelly + freshness → verdict; hand-calculated test on the fixture (SC-001) — *agent*
- [ ] T005 [US1] mcp `evaluate_world_market` tool + `edge evaluate --world-json` CLI; evaluation id + input hash — *agent*
- [ ] T006 [US1] Skill text: "With World's MCP" section — *agent*
- [ ] T007 [US2] recorder `world-snapshot` command + web "Recorded live from World MCP" label — *agent*
- [ ] T008 Live check: a the agent session with both MCPs prices the current hourly BTC market (manual, read-only) — *the agent*
- [ ] T009 Codex review of `depth.ts` and `evaluate.ts` (fees) — *Codex*
