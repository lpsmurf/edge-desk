# Feature Specification: World fair-value scanner

**Feature Branch**: `001-world-fair-value`
**Created**: 2026-12-02
**Status**: Draft
**Issue**: lpsmurf/edge-desk#1
**Input**: "Discover live World Up/Down and Match Result markets; compute a fair value for each (Phoenix mark price plus realized volatility for Up/Down, no-vig bookmaker line for sports); show the edge after World fees, Phoenix fees and builder fees; every number carries its source and timestamp."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - See which live crypto Up/Down markets are mispriced (Priority: P1)

A trader opens the scanner and sees every live World Up/Down market (BTC, ETH, SOL, HYPE, XRP; 15-minute and 60-minute windows) with the World YES/NO prices, our fair probability of YES, and the net edge on each side after all fees. Markets are sorted by net edge. Each row shows when each input was read and where it came from.

**Why this priority**: This is the core of the product and the main demo. Crypto Up/Down markets run around the clock, so it can be shown live at any hour, and its fair value uses Phoenix prices, which ties two judges' products together.

**Independent Test**: Run the scanner against live World and Phoenix data; for any listed market, recompute fair value and net edge by hand from the displayed inputs and get the same numbers.

**Acceptance Scenarios**:

1. **Given** an active `WXBTC60M` market with 40 minutes left, open price $67,600, Phoenix BTC mark $67,800 and 1-hour realized volatility of 45% annualized, **When** the scanner runs, **Then** it shows a fair YES probability above 0.5, the World YES ask and bid, and a net edge per side that already subtracts the World fee at that price.
2. **Given** a market whose open price has not been published yet, **When** the scanner runs, **Then** the row is shown as "waiting for open price" and no edge is computed.
3. **Given** Phoenix data older than the freshness limit, **When** the scanner runs, **Then** affected rows are labelled stale and marked not actionable.

---

### User Story 2 - See mispriced sports match markets (Priority: P2)

The same scanner lists live World Match Result markets alongside crypto, with fair value taken from a sharp bookmaker's no-vig line for the same match.

**Why this priority**: Sports markets are less of a speed game than 15-minute crypto windows, so a real edge is more plausible there, but they depend on an external odds feed and on matching World events to bookmaker fixtures.

**Independent Test**: For a listed match, compare the displayed fair probabilities to the bookmaker's decimal odds de-vigged by hand.

**Acceptance Scenarios**:

1. **Given** a World match market and a matched bookmaker fixture, **When** the scanner runs, **Then** it shows the no-vig probability per outcome, the World prices, and the net edge per outcome.
2. **Given** a World match market with no confident bookmaker match, **When** the scanner runs, **Then** it is listed as "no reference price" and not ranked.

---

### User Story 3 - Agents and scripts read the same ideas (Priority: P3)

A developer or agent requests the current list of ideas as structured data (JSON) with the same fields as the screen.

**Why this priority**: The MCP server and CLI (spec 006), the ledger (spec 002) and the web terminal (spec 005) all consume this output; one shared format avoids three slightly different numbers.

**Independent Test**: Request the JSON output and validate it against the idea schema; values match the screen for the same snapshot.

**Acceptance Scenarios**:

1. **Given** a running scanner, **When** a client requests ideas, **Then** it receives a list of ideas each with market id, side, World price, fair probability, gross edge, every fee component, net edge, suggested size, inputs with source and timestamp, and an actionable flag with reason.

---

### Edge Cases

- World market with an ask but no bid (selling impossible): show it, mark the sell side unavailable.
- Market closes or resolves between discovery and display: drop it on the next refresh; never show a resolved market as actionable.
- Fewer than N minutes left (default 3): the window is too short to act on; mark not actionable ("too close to expiry").
- Phoenix or World API errors or rate limits: keep the last good data, mark it stale, back off; never crash the scanner.
- World settles on a Chainlink 60-second average, not the instantaneous price: near expiry the fair value must account for the averaging window (or the market is excluded inside the last averaging window).
- Price at exactly the open price: YES wins ties (close ≥ open).
- Outcome prices of 0 or 1, or fair value of exactly 0 or 1: the edge and Kelly size must not divide by zero.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: System MUST discover active World Up/Down events for the supported series (`WXBTC15M`, `WXBTC60M` and the ETH, SOL, HYPE, XRP equivalents where they exist) and their YES/NO outcome mints, open price, window start and close time.
- **FR-002**: System MUST read World best bid and ask for each outcome from the market orderbook.
- **FR-003**: System MUST compute the fair probability that an Up/Down window closes at or above its open price, from the current reference price (Phoenix mark price of the same asset), the open price, the time remaining, and a realized-volatility estimate from recent Phoenix candles.
- **FR-004**: System MUST compute, per side (buy YES, buy NO), gross edge = fair probability − ask, and net edge = gross edge − World platform fee (k·p·(1−p) per contract) − any World protocol fee − expected slippage.
- **FR-005**: System MUST compute a suggested position size by fractional Kelly on the fee-adjusted price, capped by a maximum stake per idea and a maximum share of bankroll; both caps are parameters.
- **FR-006**: System MUST attach to every input value its source (World, Phoenix, bookmaker) and the time it was read, and mark an idea not actionable when any input is older than its freshness limit.
- **FR-007**: System MUST rank actionable ideas by net edge and hide ideas whose net edge is below a minimum threshold (parameter, default 2 percentage points) from the default view while still returning them on request.
- **FR-008**: System MUST support World Match Result markets with fair value from a sharp bookmaker's two- or three-way odds, de-vigged proportionally, and MUST only use a bookmaker match above a confidence threshold.
- **FR-009**: System MUST expose ideas as structured data with a documented schema (used by specs 002, 005, 006).
- **FR-010**: All pricing, fee, edge and sizing logic MUST live in `packages/core` as pure functions with unit tests; network access lives in `packages/venue-world` and `packages/venue-phoenix`.
- **FR-011**: System MUST NOT build, sign or submit any transaction (that is spec 004).
- **FR-012**: World and odds API keys MUST only be read server-side from the environment.

### Key Entities

- **Market**: a World market — ticker, variant (Up/Down or Match Result), outcome mints, close time, open price (Up/Down), status.
- **Quote**: best bid and ask for one outcome at a point in time, with source and timestamp.
- **Reference**: an outside price or probability used for fair value — Phoenix mark price and volatility, or bookmaker no-vig probabilities — with source and timestamp.
- **FairValue**: fair probability per outcome plus the method and inputs used.
- **Idea**: one tradable side of one market — quote, fair value, fee breakdown, gross and net edge, suggested size, actionable flag and reason.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: The scanner lists every active supported World Up/Down market within 10 seconds of start and refreshes at least every 5 seconds.
- **SC-002**: For 20 randomly chosen ideas, a hand calculation from the displayed inputs matches the displayed fair value and net edge to within 0.1 percentage points.
- **SC-003**: No idea is shown as actionable with an input older than its freshness limit (verified by unit tests and by cutting the network in a manual test).
- **SC-004**: Over a 24-hour recorded run (spec 002), the fair-value model's YES probabilities are calibrated: in each 10-point probability bucket with at least 30 resolved markets, the realized YES rate is within 10 points of the bucket's average prediction. If not, the demo says so.
- **SC-005**: `packages/core` pricing and edge functions have unit tests covering ties, zero/one prices, missing open price and near-expiry cases.

## Assumptions

- World API access: a production API key is available by Thursday 3 Dec. Until then, development uses recorded fixtures of World responses shaped as in the public docs.
- Phoenix public market data (mark price, candles) needs no authentication (confirmed in Phoenix SDK docs).
- The Phoenix mark price is a close enough proxy for the Chainlink price World settles on; the difference is measured during the recorded run and shown in the demo.
- Fair value for Up/Down uses a driftless log-normal model over the remaining time with realized volatility; this is a documented, deliberately simple baseline, not a claim of edge.
- Sports odds come from an odds API reachable with a key (the provider `polysharp` used); if none is available in time, User Story 2 drops and the scanner ships crypto-only.
- Only work done during the hackathon is scored; pure helpers ported from `polysharp` (de-vig, Kelly, ledger state) are ported in a separate, labelled commit.
- Supported region: the developer's own use from the Netherlands is assumed allowed; to be confirmed against World's restricted-countries list before any real trade.
