# Feature Specification: World order prepared by Edge Desk, approved in PayBox

**Feature Branch**: `012-world-order-approval` | **Created**: 2026-12-03 | **Status**: Draft | **Depends on**: 011

**Input**: "Edge Desk prepares the exact World order (outcome mint, size, slippage). The user's agent submits it through PayBox under an approval-gated grant and the user approves it in PayBox. A Phoenix hedge can go alongside through Solflare."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Turn an evaluation into a World order the user approves (Priority: P1)
After `evaluate_world_market` (spec 011) finds a positive net edge, the user says "prepare it". Edge Desk's
`prepare_world_order` returns a World order ticket: market ticker and title, the exact YES or NO mint, size in
atomic USDC, max slippage, a max average price, an expiry, and the evaluation it came from. It also returns
the exact arguments for PayBox's `world_buy_outcome`. The user's own agent session submits those arguments;
with an approval-gated grant PayBox shows `pending_approval`, and the user approves or denies in PayBox.

**Why this priority**: It closes the loop from "World market looks cheap" to "position held", with a human
approving in the wallet provider, which matches "agents prepare, humans approve".

**Independent Test**: For a recorded evaluation, the ticket's mint, size and slippage match the evaluation;
the generated `world_buy_outcome` arguments validate against the recorded PayBox schema; a ticket older than
its expiry or with a re-check that fails is refused.

**Acceptance Scenarios**:
1. **Given** a fresh evaluation with net edge ≥ the minimum, **When** `prepare_world_order` runs, **Then** it returns a ticket with mint, atomic size, max slippage (bps), max average price, expiry ≤ 2 minutes, and the `world_buy_outcome` arguments (without `credential_id`, which only the user's session fills in).
2. **Given** the ticket, **When** `check_world_order` runs with a fresh order book read from World's MCP, **Then** it re-walks the book and says "still valid" or "refused: price moved / edge gone / expired".
3. **Given** an evaluation with no positive edge, stale inputs, or a size above the per-ticket cap, **When** prepare runs, **Then** it refuses with the reason.
4. **Given** the order went through PayBox, **When** the user pastes the PayBox request id or transaction signature, **Then** `record_world_fill` writes the fill to the ledger (spec 002) linked to the ticket and evaluation.

### User Story 2 - Hedge the World position on Phoenix in the same flow (Priority: P2)
For an Up/Down or barrier position, the ticket offers a Phoenix hedge leg (size from `core/hedge.ts`), built as
today's unsigned Phoenix order and opened in Edge Desk for approval in Solflare via the existing hand-off link.

**Independent Test**: The hedge leg's size and direction match `hedge.ts` for the recorded position; it uses the existing verified Phoenix ticket path unchanged.

### Edge Cases
- Grant is autonomous, not approval-gated → out of scope; docs and the skill tell the user to use approval-gated.
- PayBox returns a region block → the user follows PayBox's message; Edge Desk does not retry or re-submit.
- User approves after the ticket expired → the fill is still recorded, flagged "approved after expiry".
- Partial fill → recorded at the filled size.

## Requirements *(mandatory)*
- **FR-001**: `prepare_world_order` MUST only accept an evaluation produced by spec 011 in the same session (by evaluation id and hash) that is still fresh.
- **FR-002**: The ticket MUST carry max size, max slippage and an expiry (constitution V). Defaults: max $25, 200 bps, 120 s; configurable lower, never higher without a config change.
- **FR-003**: The `world_buy_outcome` arguments MUST be built from the ticket only: `market_mint` = the ticket's exact mint, `size` = atomic USDC, `slippage_bps` = ticket slippage. `credential_id` is left for the user's session.
- **FR-004**: Edge Desk MUST NOT call `world_buy_outcome`, `world_change_position` or `world_redeem`, MUST NOT hold a PayBox credential, and MUST NOT poll PayBox. [NEEDS CLARIFICATION: constitution V says agents "never submit". Proposed v1.1.0 amendment: the user's own agent may submit an Edge Desk ticket into a wallet provider's approval queue when the grant is approval-gated and the user approves each order there. Ratify or not?]
- **FR-005**: `check_world_order` MUST re-walk a fresh order book against the ticket's max average price and min edge before the user submits (constitution security: re-fetch before signing).
- **FR-006**: Ticket building and checks live in `packages/ticket` (World leg) and `packages/core` (maths); tools in `apps/mcp`. Codex reviews ticket and check code before merge.
- **FR-007**: The Edge Desk skill text MUST tell the agent: show the ticket, get the user's explicit go-ahead, submit once, never re-submit the same ticket, and report PayBox's status honestly.

## Success Criteria *(mandatory)*
- **SC-001**: Generated `world_buy_outcome` arguments validate against the recorded PayBox schema for 100% of test tickets.
- **SC-002**: Every refusal path (stale, expired, edge gone, over cap, wrong mint) is tested.
- **SC-003**: Demo: evaluation → ticket → user approves in PayBox → ledger entry, in under 2 minutes.

## Key Entities
- **WorldOrderTicket**: id, evaluation id/hash, ticker, mint, side, size (atomic USDC), max avg price, slippage bps, expiry, created_at, optional hedge leg.
- **WorldFill**: ticket id, PayBox request id or tx signature, filled size, average price, time, flags.

## Assumptions
- PayBox `world_buy_outcome` schema as recorded on 2026-12-03: `credential_id`, `market_mint`, `size` (atomic USDC), `slippage_bps`, `value_cents`.
- The user creates an approval-gated grant in PayBox themselves.
