# Feature Specification: Ticket and Solflare signing

**Feature Branch**: `004-ticket-and-signing` (built on `005-web-terminal` + `003-phoenix-hedge`) | **Created**: 2026-12-02 | **Status**: Draft | **Issue**: lpsmurf/edge-desk#9

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Sign a Phoenix order in Solflare (Priority: P1)
From the web terminal a trader connects Solflare, opens a ticket for a Phoenix order (a hedge for a World idea, a copy of a trader's position, or a manual order), sees symbol, side, size, worst price, estimated and maximum fees, margin preview and an expiry countdown, and approves it in Solflare. The app re-checks freshness right before asking the wallet and shows the transaction signature with an explorer link afterwards.

**Independent Test**: With Solflare connected to a funded Phoenix account, a tiny order goes from ticket to confirmed signature; with an unfunded account, simulation fails before the wallet prompt and the error is shown plainly.

### User Story 2 - Two-leg ticket: World outcome + Phoenix hedge (Priority: P2, needs World key)
For an actionable World idea, the ticket holds the World `/order` transaction and the Phoenix hedge transaction; the user approves both (one `signAllTransactions` prompt if Solflare supports it, otherwise two prompts in a fixed order: World first, then hedge). If the first leg fails, the second is not sent.

### User Story 3 - Fixture and stale protection (Priority: P1)
Fixture ideas and expired tickets can't reach the wallet; re-quote replaces the transaction.

### Edge Cases
- Wallet rejects: ticket returns to editable state, nothing sent.
- Blockhash expired before approval: rebuild automatically once, then ask the user to re-open.
- Network mismatch (wallet on devnet): refuse with a clear message.
- Phoenix account not activated: show onboarding steps (link to Phoenix), no order.

## Requirements *(mandatory)*
- **FR-001**: Server route `/api/ticket/phoenix` builds unsigned transactions with `buildMarketOrderTx` (spec 003) for the connected wallet's public key; it validates the key as a 32-byte public key and never receives a signature or secret.
- **FR-002**: Client signs and sends with Wallet Standard (`solana:signAndSendTransaction`, chain `solana:mainnet`); no `@solana/wallet-adapter`.
- **FR-003**: Before the wallet prompt: `assertTicketFresh`, re-simulate (`simulateTransaction`, sigVerify false), show maximum fees; any failure blocks the prompt.
- **FR-004**: Ticket limits: max size per order (config, default $100 notional for the demo), max slippage (default 50 bps), expiry 30 s.
- **FR-005**: `packages/ticket` holds the pure ticket state machine (draft → quoted → simulated → awaiting-signature → sent → confirmed | failed | expired) with tests.
- **FR-006**: Codex review before merge (signing path).

## Success Criteria *(mandatory)*
- **SC-001**: A real tiny Phoenix order is signed in Solflare and confirmed on mainnet during the demo recording (manual, by the owner).
- **SC-002**: State machine tests cover every transition and the fixture/expired/rejected paths.
- **SC-003**: No code path sends a transaction without a wallet signature (Codex-verified).

## Assumptions
- The owner tests with a small amount of their own USDC on Phoenix; the agent never signs or handles funds.
