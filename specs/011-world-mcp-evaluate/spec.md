# Feature Specification: Evaluate a World market read through World's MCP

**Feature Branch**: `011-world-mcp-evaluate` | **Created**: 2026-12-03 | **Status**: Draft

**Input**: "The agent reads a market and its order book from World's MCP; Edge Desk returns fair value, edge after the real spread and fees, and a stake size, using live Phoenix data. No World API key needed."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Ask an AI agent whether a World market is mispriced (Priority: P1)
A trader asks their AI agent "is the BTC hourly Up/Down market worth buying?". The agent finds the market with World's
MCP (`world_search`, `world_get_markets`, `world_orderbook`), then calls Edge Desk's `evaluate_world_market`
with what it read. Edge Desk answers with fair YES/NO, the price you would actually pay for a given stake
(walking the order book), every fee, the net edge per side, a Kelly stake, and a plain verdict.

**Why this priority**: It is the hook for the World judges: Edge Desk runs live on World's own MCP, and it
replaces fixture data with real quotes without an API key.

**Independent Test**: Feed a recorded World MCP payload (the 2026-12-03 `WXBTC60M-26DEC031300-60` market and
order book) plus fixed Phoenix inputs; the output matches hand-computed fair value, average fill price and net edge.

**Acceptance Scenarios**:
1. **Given** an hourly Up/Down market with open price K, 26 minutes left, and an order book, **When** evaluated with stake $10, **Then** the result shows fair YES, average fill price for $10 on each side, fees, net edge per side, and a verdict.
2. **Given** a stake larger than the book's depth on that side, **When** evaluated, **Then** the result says how much fills, at what average price, and marks the rest unfillable.
3. **Given** a payload whose `read_at` is older than the freshness limit, or a market inside its last 60 seconds, **When** evaluated, **Then** the verdict is "stale" or "not actionable" and no stake is suggested.
4. **Given** a market type Edge Desk can't price yet (sports, barrier before spec 013), **When** evaluated, **Then** it returns "unsupported market type" with the reason, not a number.

### User Story 2 - Same evaluation in the web terminal (Priority: P2)
The web terminal can show a "Recorded live from World MCP" snapshot: a payload saved by the recorder from a
real MCP read, labelled with its read time, priced with the same function.

**Independent Test**: A saved snapshot renders with source "World MCP (via PayBox), recorded <time>" and never as "live".

### Edge Cases
- Order book side empty → that side "no liquidity", edge not shown.
- Prices given as strings, cents or 0–1 decimals → normalised; anything outside 0–1 after normalising is rejected.
- Payload for a different market than the ticker named → rejected (ticker, mints and close time must agree).
- Payload fields the agent did not pass (e.g. open price missing) → "missing input: open price", no guess.
- Phoenix data stale → verdict "stale reference".

## Requirements *(mandatory)*
- **FR-001**: The Edge Desk MCP server MUST expose `evaluate_world_market` taking: market (ticker, title, type, YES/NO mints, open price or strike, close time, status), order book (bids/asks per side with price and size), `read_at` (ISO time the agent read World), stake in USD, optional max slippage. All validated with a schema; unknown fields ignored.
- **FR-002**: The payload MUST be treated as untrusted input: validated, size-limited, and never echoed as instructions. Text fields are shown as data only.
- **FR-003**: Fair value for Up/Down markets MUST use the existing `fairYes` model with live Phoenix mark and volatility fetched by Edge Desk itself, not passed in by the agent.
- **FR-004**: Executable price MUST come from walking the order book for the stake (average fill price, filled amount), not from the top-of-book midpoint.
- **FR-005**: Net edge MUST be after World fees and spread (constitution III). The result MUST list each fee.
- **FR-006**: Every number MUST carry source and time: World values "World MCP (via PayBox), read_at <time>, passed by agent"; Phoenix values with their own fetch time (constitution II).
- **FR-007**: Freshness limit for World inputs: 30 s for markets closing within 1 hour, 5 min otherwise. Older → stale.
- **FR-008**: Pricing and depth walk MUST live in `packages/core` (pure, tested); payload parsing in `packages/venue-world`; the tool in `apps/mcp`.
- **FR-009**: Edge Desk MUST NOT call any PayBox or World tool itself, and MUST NOT accept or store a PayBox credential.
- **FR-010**: The `edge` CLI MUST accept the same payload from a file or stdin (`edge evaluate --world-json <file>`).

## Success Criteria *(mandatory)*
- **SC-001**: On the recorded 2026-12-03 payload, fair value and average fill price match a hand calculation to 4 decimals (tested).
- **SC-002**: An agent session with World's MCP and Edge Desk's MCP goes from "is this BTC market mispriced?" to a priced answer in one exchange, with no World API key.
- **SC-003**: Malformed or mismatched payloads are rejected with a named reason (tested for at least 8 cases).

## Key Entities
- **WorldMarketSnapshot**: market fields + order book + `read_at` + source label.
- **Evaluation**: fair YES/NO, per-side fill (amount, average price), fee list, net edge, Kelly stake, verdict, input sources and ages.

## Assumptions
- World MCP output shapes are as recorded on 2026-12-03; the parser is tested against those recordings and fails closed on change.
- Up/Down settlement is the 60-second TWAP described in spec 001; open price comes from the market's "price to beat".
- World fees: same schedule as spec 001's `feeBreakdown`; to confirm against World's docs before submission.
