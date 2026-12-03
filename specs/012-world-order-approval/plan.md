# Implementation Plan: World order prepared by Edge Desk, approved in PayBox

**Branch**: `012-world-order-approval` | **Date**: 2026-12-03 | **Spec**: [spec.md](spec.md)

## Summary
Three MCP tools: `prepare_world_order` (evaluation → ticket + `world_buy_outcome` arguments),
`check_world_order` (re-walk a fresh order book against the ticket), and `record_world_fill` (ledger entry
from a PayBox request id or tx signature). Optional Phoenix hedge leg through the existing ticket path.

## Constitution check
- **V needs an amendment** (see spec FR-004). Until ratified, the tools ship but the README and skill say
  the submit step is done by the user in their own session. Draft wording goes into
  `docs/constitution-amendment-draft.md` (replacing the Delegate-mode draft, which this supersedes).
- I: Edge Desk never holds the PayBox credential; `credential_id` is filled by the user's session. ✔
- Security: re-check before submit (`check_world_order`). ✔ Codex review required (ticket code). ✔

## Design
1. **`packages/ticket/src/world-order.ts`**: `buildWorldOrderTicket(evaluation, limits)` and
   `worldBuyOutcomeArgs(ticket)` → `{ market_mint, size, slippage_bps }`. Size = stake × 1e6 (atomic USDC),
   integer, ≤ cap. Mint = evaluation's YES or NO mint, never looked up again.
2. **`packages/core/src/world-check.ts`**: `checkWorldOrder(ticket, freshBook, now)` → valid / refused
   (expired, avg price > max, edge < min, mint mismatch). Pure.
3. **Evaluation store**: in-memory map in the MCP process keyed by evaluation id, with input hash; expires
   after 5 minutes. `prepare_world_order` only accepts ids from it.
4. **`record_world_fill`**: writes a `world-fill` ledger event (extend `core/ledger/events.ts`) linked to
   ticket and evaluation ids. Signature verified for format only; on-chain lookup optional via existing `solana-rpc`.
5. **Hedge leg (US2)**: reuse `core/hedge.ts` and `prepare_ticket`; the ticket links both legs.
6. **Schema test**: the recorded PayBox `world_buy_outcome` input schema saved as a fixture; generated
   arguments validated against it.

## Risks
- PayBox changes its schema → fixture test fails; regenerate from `get_contract`.
- User submits an expired ticket → ledger flags "approved after expiry"; skill tells the agent to run `check_world_order` first.
