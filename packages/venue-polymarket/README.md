# @edge-desk/venue-polymarket

Read-only Polymarket public market data, used as the reference price for World sports game markets
(spec 016). No key, no account, no orders.

## What it reads

| Call | Endpoint | Used for |
| - | - | - |
| `openMoneylineGames(tagId)` | Gamma `GET /markets?sports_market_types=moneyline&closed=false&tag_id=` (paged, 100 per page) | the open games of one league, to match World games |
| `book(tokenId)` | CLOB `GET /book?token_id=` | live best bid / ask and book timestamp per outcome |
| `publicSearch(q)` | Gamma `GET /public-search` | ad hoc lookups |
| `eventBySlug(slug)` | Gamma `GET /events/slug/{slug}` | ad hoc lookups |
| `teamsByLeague(league)` | Gamma `GET /teams?league=` | team names and abbreviations (alias table) |

Docs: https://docs.polymarket.com/market-data/discover-markets.md and
https://docs.polymarket.com/market-data/prices-order-books.md. Shapes verified live 2026-12-04.

Every response is untrusted: validated with zod, malformed items dropped, unknown flags fail closed
(a market without `closed: false` counts as closed). Every value carries its source and fetch time.
Requests are serialised, spaced (default 250 ms), time out (default 8 s) and are size-capped (8 MB).

## Terms (https://polymarket.com/tos)

Polymarket's terms cover API "Data". This package follows them as follows:

- Data is read **live at runtime only**, at a modest rate, with the generic User-Agent `edge-desk`.
- Nothing fetched is cached to disk. **No Polymarket price data is committed** to this repo.
- Committed files hold only: World data (recorded from World), match labels (World event ticker ↔
  Polymarket slug, confidence, reason; no prices) in `packages/venue-world/fixtures/mcp/sports/match-labels.json`,
  team names/abbreviations in `packages/core/src/sports/teams.generated.ts`, and the **hand-made, synthetic**
  Polymarket-shaped fixtures in `fixtures/synthetic/` (invented values, unit tests only).

## Why not Kalshi

Kalshi was dropped as a reference on 2026-12-04: its Developer Agreement limits API use to the member's own
Kalshi trading and bars caching or sharing the data, which an evaluation tool showing prices to a user does
not fit.

## Caveat

Polymarket is another prediction market, not a sharp bookmaker: agreement between it and World is
evidence, not proof. Evaluations say so.

## Scripts (network; run by hand)

```bash
pnpm --filter @edge-desk/venue-polymarket gen-team-aliases     # rewrites core/src/sports/teams.generated.ts
pnpm --filter @edge-desk/venue-polymarket match-world-sports   # SC-001: writes match-labels.json, prints precision/coverage
```
