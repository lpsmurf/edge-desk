# Feature Specification: Web terminal

**Feature Branch**: `005-web-terminal` (stacked on `001-world-fair-value`) | **Created**: 2026-12-02 | **Status**: Draft | **Issue**: lpsmurf/edge-desk#3

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Scanner view (Priority: P1)
A trader opens the site and sees the live idea table: World market, outcome, ask, fair probability, gross edge, fees, net edge, suggested stake, reason, and data ages. Rows refresh every 5 s. A banner says clearly when World data is fixture data, and fixture rows can never be traded.

**Independent Test**: Open the page with the recorder's scan in fixture mode; the table renders the same numbers as `scan --fixtures --json`, the fixture banner shows, and the trade button is disabled on every row.

### User Story 2 - Idea card: why this number (Priority: P1)
Clicking a row opens a card that explains the idea: model inputs with source and age (Phoenix mark, open price, σ, time left), the formula in plain words, the fee breakdown (with "unverified" components highlighted), and the calibration evidence from the backtest (bucket for this probability: predicted vs realized, count).

### User Story 3 - Connect Solflare and preview a ticket (Priority: P1)
The trader connects Solflare (Wallet Standard). For a Phoenix hedge or a copy trade, the app builds an unsigned transaction server-side, shows a ticket (symbol, side, size, worst price, all fees, expiry countdown), re-quotes before signing, and asks Solflare to sign and send. The app never sees a key.

### User Story 4 - Leaderboard and ledger views (Priority: P2)
Tabs for the copy-trader leaderboard (spec 008) and the ledger report (spec 002): calibration table and paper entries.

### Edge Cases
- Wallet not installed: show install link, everything else works read-only.
- Server data stale > freshness limit: rows grey out with "stale".
- Ticket expired before signing: re-quote required; old transaction discarded.
- Mobile width: table collapses to cards.

## Requirements *(mandatory)*
- **FR-001**: Next.js (App Router) in `apps/web`; server route handlers call `@edge-desk/core`, `venue-world`, `venue-phoenix`; API keys only server-side.
- **FR-002**: Wallet via Wallet Standard (`@wallet-standard/react` or `@solana/react`), not `@solana/wallet-adapter` (pins web3.js 1.x, rejects v1 transactions).
- **FR-003**: Every number displays source and age on hover or inline (constitution II); net edge is the headline, gross edge secondary (III).
- **FR-004**: Fixture data visibly labelled and non-tradeable; unverified fees highlighted.
- **FR-005**: UI components from React Bits / SmoothUI first (house rule); one accent colour; calm, dense trading layout; `ax lint-design` (Impeccable) clean.
- **FR-006**: No transaction is signed except by the wallet; tickets have expiry and max slippage.

## Success Criteria *(mandatory)*
- **SC-001**: First meaningful paint under 2 s on desktop; table refresh doesn't shift layout.
- **SC-002**: A first-time user goes from landing to a signed Phoenix order preview in under 60 s (manual test).
- **SC-003**: Lighthouse accessibility ≥ 90; keyboard navigable table and ticket.

## Assumptions
- Deployed on Vercel (author lpsmurf for commits). World key added as a Vercel env var when it arrives.
- Spec 003's order builder and 008's leaderboard land before US3/US4 are wired; until then those panels use stubs behind the same interface.
