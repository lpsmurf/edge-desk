# Tasks: Ticket and Solflare signing

- [ ] T001 packages/ticket: pure state machine (draft → quoted → simulated → awaiting-signature → sent → confirmed | failed | expired | rejected) with limits (max notional, max slippage, expiry); tests for every transition — *agent*
- [ ] T002 apps/web `/api/ticket/phoenix` (POST {authority, symbol, side, baseUnits, maxSlippageBps}): validates public key, enforces limits, calls buildMarketOrderTx + previewMargin, simulates (sigVerify false), returns {txBase64, summary, margin, simulation}; JSON errors with stable codes — *agent*
- [ ] T003 apps/web wallet: Wallet Standard discovery (Solflare first), connect/disconnect, chain check (solana:mainnet), signAndSendTransaction; no wallet-adapter — *agent*
- [ ] T004 apps/web ticket drawer: from idea hedge (hedgeForPosition), copy-trade (stub until 008), or manual; countdown, assertTicketFresh before prompt, re-quote, result with explorer link; fixture ideas blocked — *agent*
- [ ] T005 Two-leg World + Phoenix (US2) — blocked on World key; implement interface + UI states only — *agent*
- [ ] T006 Codex review of the signing path — *Codex*
