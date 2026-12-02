# Tasks: Phoenix hedge and order building

- [ ] T001 [US1] core `hedge.ts`: `binaryDelta({S,K,tauSec,sigmaAnnual,twapSec,basis})` from fairYes internals; `hedgeForPosition({ outcome: "YES"|"NO", contracts, delta, S, lotSize, minSize, takerFee, builderBps, tauSec, S_K_gap })` → `{ side, baseUnits, notionalUsd, feeUsd, unstable, reason }`; tests incl. finite difference — *agent*
- [ ] T002 [US2] venue-phoenix `orders.ts`: `buildMarketOrderTx({ authority, symbol, side, baseUnits, maxSlippageBps, builder? })` → `{ txBase64, summary }` using Rise `client.orderPackets.buildMarketOrderPacket` + `client.ixs.buildPlaceMarketOrder`, assembled into an unsigned v0 tx (fee payer = authority, recent blockhash); trader-account check; Flight if available — *agent*
- [ ] T003 [US2] spike script: build for a live public authority, decode, `simulateTransaction` with sigVerify false; report — *agent*
- [ ] T004 [US3] margin preview via Rise margin helpers — *agent*
- [ ] T005 Codex review of orders.ts and hedge.ts — *Codex*
