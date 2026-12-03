# Tasks: Phoenix hedge and order building

- [x] T001 [US1] core `hedge.ts`: `binaryDelta({S,K,tauSec,sigmaAnnual,twapSec,basis})` from fairYes internals; `hedgeForPosition({ outcome: "YES"|"NO", contracts, delta, S, lotSize, minSize, takerFee, builderBps, tauSec, S_K_gap })` → `{ side, baseUnits, notionalUsd, feeUsd, unstable, reason }`; tests incl. finite difference — *agent*
- [x] T002 [US2] venue-phoenix `orders.ts`: `buildMarketOrderTx({ authority, symbol, side, baseUnits, maxSlippageBps, builder? })` → `{ txBase64, summary }` using Rise `client.orderPackets.buildMarketOrderPacket` + `client.ixs.buildPlaceMarketOrder`, assembled into an unsigned v0 tx (fee payer = authority, recent blockhash); trader-account check; Flight if available — *agent*
- [x] T003 [US2] spike script: build for a live public authority, decode, `simulateTransaction` with sigVerify false; report — *agent*
- [x] T004 [US3] margin preview via Rise margin helpers — *agent*
- [x] T005 Codex review of orders.ts and hedge.ts — *Codex*

## Notes (2 Dec 2026)
- T001: `relGap` = |S−K|/K and `stakeUsd` were added to the hedge input. The 10×-stake flag was removed after review (it fired for almost every near-the-money hedge, ≈213× at S = K, 30 min, σ 50%); `notionalToStake` is reported for information only.
- T002: a market order needs ~490–500k CU, so every tx starts with SetComputeUnitLimit (default 800k). Flight routing uses the SDK's `flight` client config (beta) with the approved fee as `feeBpsOverride`; the built instruction is decoded and must carry that fee. Not yet tested against a real registered builder.
- T003: `pnpm --filter @edge-desk/venue-phoenix spike:order` — a one-lot SOL short for a live trader simulated with `err: null` (~485k CU).
- T004: built from the exchange cache + latest market stats + collateral assets (`MarginMarketParamsStore` does not type-check against `PhoenixHttpClient` in rise 0.11.1).
- T005: Codex review AX 20261202-a9d65a fixed: no 10× flag, Flight fee override checked in the built ix, conservative margin preview (worst price + max fees), stale-mark and ticket-expiry checks, sanitised errors, est/max fees, exact lot flooring.
