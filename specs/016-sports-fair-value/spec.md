# Feature Specification: Sports markets priced from a de-vigged bookmaker line

**Feature Branch**: `016-sports-fair-value` | **Created**: 2026-12-03 | **Status**: Draft | **Depends on**: 011 | **Revives**: spec 001 user story 2

**Input**: "World's markets are mostly sports. Price them from Polymarket/Kalshi prices for the same game (free, open), optionally a bookmaker line, and show the edge after spread and fees."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Evaluate a World match market against the bookmaker (Priority: P1)
`evaluate_world_market` accepts World match markets (e.g. Champions League, NBA). Edge Desk fetches the same
match from an odds API server-side, de-vigs it with the existing `core/devig.ts`, and returns fair probability
per outcome, depth-walked World price, and net edge.

**Why this priority**: Sports are most of World's volume and less of a speed game than hourly crypto. It is
P3 only because it needs an outside odds key.

**Independent Test**: For a recorded World match and recorded odds, fair probabilities equal a hand de-vig; a low-confidence match is refused.

**Acceptance Scenarios**:
1. **Given** a World match market and a matched bookmaker fixture (teams + kickoff within 15 min), **When** evaluated, **Then** fair probability, World fill price and net edge per outcome are shown with both sources and times.
2. **Given** no confident match, **Then** "no reference price", not ranked.
3. **Given** a live (in-play) match, **Then** "in-play not supported".

### Edge Cases
- Team name variants (e.g. "Man Utd" vs "Manchester United") → alias table; ambiguous → refused.
- Three-way markets (draw) vs World binary per outcome → mapped per outcome.
- Odds older than 60 s → stale.

## Requirements *(mandatory)*
- **FR-001**: Reference prices come first from **Polymarket and Kalshi public market data** (free, no key, read-only): the matching market's mid, de-vigged across its outcomes, with spread shown. The Odds API free tier (key server-side, after a written data-retention check, Gate VI) is an optional second source if time allows. Pinnacle has had no public API since 2025-07-23. Decided with the user 2026-12-03. Terms of both public APIs are checked and linked before use.
- **FR-002**: Matching (teams, kickoff, league) with a confidence score; only above threshold is priced.
- **FR-003**: De-vig with the existing proportional method; method named in the output.

## Success Criteria *(mandatory)*
- **SC-001**: Matching precision ≥ 95% on a recorded set of 50 World sports markets (no wrong-match pricing).
- **SC-002**: Demo shows one sports market evaluated live.

## Assumptions
- Odds provider has the leagues World lists (UCL, NFL, NBA, NHL).
- No key needed for the primary source, so this no longer depends on a signup.
- Polymarket and Kalshi are other prediction markets, not sharp bookmakers: agreement between them is evidence, not proof, and the output says so.
