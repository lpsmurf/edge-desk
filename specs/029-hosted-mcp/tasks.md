# Tasks: Hosted MCP server

- [x] T000 Owner decisions: access model, World/Polymarket terms, host — *User*
- [x] T001 [US2] `hosted-config.ts` + tests: env parsing, defaults, invalid values fall back, hosted defaults off for Polymarket and World live — *agent*
- [x] T002 [US2] `tool-policy.ts` + tests: hosted table; every tool registered in `server.ts` has a policy entry (test fails otherwise) — *agent*
- [x] T003 [US2] `server.ts`: register only allowed tools; hosted description suffix; stdio output unchanged (snapshot test of `tools/list`) — *agent*
- [x] T004 [US2] `handlers.ts`: `idMode: 'random'`, per-client store bounds, `polymarketEnabled`, `worldLive`; tests for no collision between clients, own-only eviction, zero Polymarket calls when off — *agent*
- [x] T005 [US2] `client-limit.ts` + tests: per-client and global buckets, per-tool overrides, concurrency cap, idle eviction — *agent*
- [x] T006 [US2] `request-log.ts` + test: fixed fields, HMAC client tag, sensitive values never logged — *agent*
- [x] T007 [US1] `http.ts`: guard (Host, Origin, CF-Connecting-IP only when trusted), `/healthz`, `createMcpHandler` via a node:http adapter, timeouts, SIGTERM — *agent*
- [x] T008 [US1] HTTP integration test with the SDK client: tools/list (both eras), a tool call, 413, rate limit, Host/Origin refusals, unknown path 404 — *agent*
- [ ] T009 [US1] (deferred: SHOULD, not needed at launch) Optional 2 s shared Phoenix read cache with source/time kept; test that freshness labels are unchanged — *agent*
- [x] T010 [US3] Connect tab "By URL" option behind `NEXT_PUBLIC_EDGE_MCP_URL`; verify client setup syntax against current ChatGPT/Claude/Codex docs — *agent*
- [x] T011 `deploy/hosted-mcp/` (Dockerfile or systemd unit, cloudflared example), `docs/hosted-mcp.md`, README, SKILL.md, `.env.example` — *agent*
- [x] T012 Full gate `pnpm lint && pnpm build && pnpm typecheck && pnpm test`; MCP Inspector against local HTTP — *agent*
- [ ] T013 PR; Codex second review via AX task board — *agent*
- [ ] T014 Deploy, DNS `mcp.edgedesk.hfsp.cloud`, set `NEXT_PUBLIC_EDGE_MCP_URL` — *User go-ahead required*
