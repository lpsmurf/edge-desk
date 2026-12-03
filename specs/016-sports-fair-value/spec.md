# Feature Specification: Sports markets priced from a de-vigged bookmaker line

**Feature Branch**: `016-sports-fair-value` | **Created**: 2026-12-03 | **Status**: Draft | **Depends on**: 011 | **Revives**: spec 001 user story 2

**Input**: "World's markets are mostly sports. Price them from a sharp bookmaker's no-vig line and show the edge after spread and fees."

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
- **FR-001**: Odds API key server-side only (constitution security). Decided 2026-12-03: no free open-source live sharp-odds source exists (Pinnacle closed its public API on 2025-07-23). Use The Odds API free tier (500 credits/month, cached to disk) after its data-retention terms are confirmed in writing (Gate VI); cross-check against Polymarket/Kalshi public prices. The user signs up and stores the key in Keychain.
- **FR-002**: Matching (teams, kickoff, league) with a confidence score; only above threshold is priced.
- **FR-003**: De-vig with the existing proportional method; method named in the output.

## Success Criteria *(mandatory)*
- **SC-001**: Matching precision ≥ 95% on a recorded set of 50 World sports markets (no wrong-match pricing).
- **SC-002**: Demo shows one sports market evaluated live.

## Assumptions
- Odds provider has the leagues World lists (UCL, NFL, NBA, NHL).
- Drops entirely if no odds key by Sunday 6 Dec.
