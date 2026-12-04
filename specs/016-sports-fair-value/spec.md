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
  - *Note 2026-12-04*: **Kalshi is dropped.** Its Developer Agreement limits API use to the member's own Kalshi
    trading and bars caching or sharing data. The reference is **Polymarket only**. Polymarket's terms
    (https://polymarket.com/tos) cover API "Data": read live at runtime only, at a modest rate, generic
    User-Agent `edge-desk`, no committed Polymarket price dumps. Committed: World data, match labels (no
    prices), team names/abbreviations, and a hand-made synthetic Polymarket-shaped fixture for unit tests.
    Docs: https://docs.polymarket.com/market-data/discover-markets.md,
    https://docs.polymarket.com/market-data/prices-order-books.md. See `packages/venue-polymarket/README.md`.
- **FR-002**: Matching (teams, kickoff, league) with a confidence score; only above threshold is priced.
- **FR-003**: De-vig with the existing proportional method; method named in the output.

- **FR-004** (implementation 2026-12-04): match = same league, both teams (order-insensitive, alias table from
  World titles + Polymarket /teams), Polymarket `gameStartTime` UTC date equal to the World ticker date, game
  start before World's close, open moneyline only (soccer: the three result markets); one candidate above
  confidence 0.85, else "no reference price". In play from the earlier of Polymarket's start and a soccer
  ticker kickoff. Polymarket mid per outcome from the live CLOB book (spread > 0.10 or one-sided → no
  reference), quotes older than 60 s stale. Sports evaluations are display only: no World ticket.
- **FR-005** (review fixes 2026-12-04): both teams must be in the alias table (fuzzy names alone never match:
  "team not in alias table"); Polymarket start 3.5–8.5 h before World's close (doubleheaders); World event and
  all its markets active with one close time; the game record is re-read after the books (closed or not
  accepting orders → no reference). Settlement: only World rule texts verified verbatim per league count (NHL, NBA,
  NCAAMBB full game incl. overtime; NCAAFB full game, no ties; NFL full game with a tie paying 50/50, priced
  P(win) + 0.5·P(tie) and stake withheld until Polymarket's NFL tie rule is verified; EPL, MLS, Bundesliga,
  La Liga, Ligue 1, Serie A, UCL 90 minutes + stoppage); any other text withholds the stake; Draw markets skip
  the home/away check; rule candidate must equal
  the market title and World `home_or_away` must agree with Polymarket's team ordering (else no reference).
  Polymarket's basis is assumed per league (soccer regulation, US leagues incl. overtime) and the output says
  "Polymarket rules not verified by code; check before acting".

## Success Criteria *(mandatory)*
- **SC-001**: Matching precision ≥ 95% on a recorded set of 50 World sports markets (no wrong-match pricing).
- **SC-002**: Demo shows one sports market evaluated live.

## Assumptions
- Odds provider has the leagues World lists (UCL, NFL, NBA, NHL).
- No key needed for the primary source, so this no longer depends on a signup.
- Polymarket and Kalshi are other prediction markets, not sharp bookmakers: agreement between them is evidence, not proof, and the output says so.
