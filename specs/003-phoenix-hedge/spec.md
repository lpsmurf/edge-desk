# Feature Specification: Phoenix hedge and order building

**Feature Branch**: `003-phoenix-hedge` (stacked on `001-world-fair-value`) | **Created**: 2026-12-02 | **Status**: Draft | **Issue**: lpsmurf/edge-desk#8

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Size a hedge for a binary position (Priority: P1)
A trader holding (or about to buy) YES or NO contracts on a World Up/Down market sees the Phoenix perp position that offsets the binary's price sensitivity right now: side, size in base units and USD, Phoenix fees, and a warning when the hedge is unstable (close to expiry or price near the open price).

**Independent Test**: For given S, K, τ, σ and contracts, the hedge size equals −contracts × ∂P/∂S (rounded to Phoenix lot size) and matches a finite-difference check.

**Acceptance Scenarios**:
1. **Given** 100 YES contracts, S = K, 30 min left, σ = 50%, **When** sizing, **Then** the hedge is a short of 100·φ(d)/(S·sd) base units with its USD notional, fee and an "unstable" flag set to false.
2. **Given** less than 5 minutes left and |S − K| < 0.1%, **When** sizing, **Then** the hedge is shown with "unstable: high gamma near expiry" and is not pre-selected.
3. **Given** a hedge below Phoenix's minimum order size, **When** sizing, **Then** it reports "below minimum size" and offers no order.

### User Story 2 - Build an unsigned Phoenix market order (Priority: P1)
The app builds an unsigned Phoenix market-order transaction for a given wallet, symbol, side and size, with a slippage limit, ready for the user's wallet to sign. Nothing is signed or sent by the app.

**Independent Test**: Build an order for a known public authority; decode the transaction and confirm it contains one Phoenix PlaceMarketOrder instruction with the right side and size, the user as fee payer, no signatures, and a recent blockhash.

**Acceptance Scenarios**:
1. **Given** a wallet with an active Phoenix trader account, **When** building a 0.25 SOL short, **Then** an unsigned v0 transaction is returned as base64 plus a human summary (symbol, side, size, worst price, fees, builder fee).
2. **Given** a wallet with no Phoenix trader account, **When** building, **Then** it returns "account not activated" with the onboarding instructions instead of an order.
3. **Given** a Flight builder authority configured, **When** building, **Then** the order routes through Flight and the summary shows the builder fee; otherwise no builder fee.

### User Story 3 - Margin preview (Priority: P2)
Before signing, the trader sees margin required and estimated liquidation price for the hedge, computed with Phoenix's own margin helpers.

### Edge Cases
- Phoenix API or RPC unavailable: return a typed error; never a partial transaction.
- Market halted or symbol unknown: refuse with reason.
- Size precision: round to lot size toward smaller size, never larger.

## Requirements *(mandatory)*
- **FR-001**: Hedge delta MUST use the same model as spec 001 (`fairYes`), ∂P/∂S = φ(d)/(S_ref·sd); NO contracts hedge in the opposite direction.
- **FR-002**: Hedge math MUST be pure in `packages/core` with tests including a finite-difference check.
- **FR-003**: Order building MUST live in `packages/venue-phoenix`, return unsigned transactions only, and never accept or read a private key (constitution I, V).
- **FR-004**: Every order MUST carry a max slippage (worst price) and the build time; the summary states all fees (Phoenix taker 3.5 bps + builder bps).
- **FR-005**: Flight routing is optional and labelled beta.
- **FR-006**: Order building gets a Codex review before merge.

## Success Criteria *(mandatory)*
- **SC-001**: Hedge size matches finite difference to within 0.5% for 20 random cases.
- **SC-002**: A built transaction for a live public trader decodes correctly and simulates (RPC `simulateTransaction` with `sigVerify: false`) without a Phoenix program error, or fails only on missing funds/signature.
- **SC-003**: No code path in the repo can sign a transaction (grep check in CI later; reviewed by Codex now).

## Assumptions
- Phoenix trader activation needs no referral (verified 2 Dec).
- Flight in the Rise SDK is beta; if the TS API for it is unclear, ship without Flight and note it.
