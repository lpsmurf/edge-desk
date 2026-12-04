# Feature Specification: Hedge a World book on Phoenix

**Feature Branch**: `014-world-book-hedge` | **Created**: 2026-12-03 | **Status**: Draft | **Depends on**: 011, 013

**Input**: "Read the user's World positions, work out the BTC exposure they carry, and suggest the Phoenix perp size that offsets it."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - "How much BTC am I really long or short across my World bets?" (Priority: P1)
the agent reads `world_positions` for the user's wallet through World's MCP and passes it to Edge Desk's
`world_book_exposure`. Edge Desk prices each crypto position (Up/Down from spec 011, barriers from 013), computes
each position's delta to BTC (change in value per $1 move), sums them, and returns the book's net BTC delta in
USD and BTC, plus a suggested Phoenix BTC perp order that would offset it.

**Why this priority**: It is the clearest World + Phoenix combination: World for views, Phoenix for risk.

**Independent Test**: For a recorded positions payload and fixed Phoenix inputs, deltas match finite-difference
estimates (bump spot ±0.1%) within 1%; the suggested perp size equals −net delta rounded to Phoenix lot size.

**Acceptance Scenarios**:
1. **Given** a long YES on "BTC up this hour" and a long YES on "2026 low below $45k", **When** exposure runs, **Then** the first has positive delta, the second negative, and the net is shown with each line's contribution.
2. **Given** non-crypto positions (sports), **When** exposure runs, **Then** they are listed with "no BTC exposure".
3. **Given** a suggested hedge, **When** the user accepts, **Then** it goes through the existing Phoenix ticket and Solflare hand-off unchanged.

### Edge Cases
- Net delta smaller than Phoenix minimum lot → "no hedge needed".
- Positions near settlement (gamma explodes) → flagged; hedge suggested only for positions with > 10 min left.
- Positions payload for a wallet other than the one the user named → Edge Desk shows the wallet address; the user confirms.

## Requirements *(mandatory)*
- **FR-001**: Delta per position by analytic derivative where available, finite difference otherwise; pure in `packages/core`.
- **FR-002**: Suggested hedge MUST respect Phoenix lot size, max leverage and the existing ticket limits; it is a suggestion until built through `prepare_ticket`.
- **FR-003**: Positions input is untrusted and validated like spec 011; every value carries source and read time.
- **FR-004**: Output states clearly that a delta hedge does not remove binary jump risk at settlement.

## Success Criteria *(mandatory)*
- **SC-001**: Analytic vs finite-difference deltas within 1% on recorded cases (tested).
- **SC-002**: Demo shows a two-position World book and its Phoenix hedge in one exchange.

## Assumptions
- `world_positions` returns mints and sizes that `world_filter_outcome_mints` maps to tickers.
