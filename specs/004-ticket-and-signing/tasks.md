# Tasks: Ticket and Solflare signing

- [x] T001 packages/ticket: pure state machine (draft → quoted → simulated → awaiting-signature → sent → confirmed | failed | expired | rejected) with limits (max notional, max slippage, expiry); tests for every transition — *agent*
- [x] T002 apps/web `/api/ticket/phoenix` (POST {authority, symbol, side, baseUnits, maxSlippageBps}): validates public key, enforces limits, calls buildMarketOrderTx + previewMargin, simulates (sigVerify false), returns {txBase64, summary, margin, simulation}; JSON errors with stable codes — *agent*
- [x] T003 apps/web wallet: Wallet Standard discovery (Solflare first), connect/disconnect, chain check (solana:mainnet), signAndSendTransaction; no wallet-adapter — *agent*
- [x] T004 apps/web ticket drawer: from idea hedge (hedgeForPosition), copy-trade (stub until 008), or manual; countdown, assertTicketFresh before prompt, re-quote, result with explorer link; fixture ideas blocked — *agent*
- [x] T005 Two-leg World + Phoenix (US2) — blocked on World key; implement interface + UI states only — *agent*
- [x] T006 Review (Codex unavailable — two the agent code-review passes; fixed in 8abc269, 398f958, 162ce68, 8cae89c) of the signing path — *Codex*
