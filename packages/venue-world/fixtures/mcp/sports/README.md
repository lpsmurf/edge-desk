# World sports fixtures (spec 016)

- `world-games.json`: 360 World game events / 835 markets, recorded verbatim 2026-12-03T23:48Z through
  World's read-only MCP via PayBox (`world_search` / `world_get_events`). Excluded from biome formatting so it
  stays byte-for-byte.
- `match-labels.json`: output of `pnpm --filter @edge-desk/venue-polymarket match-world-sports`: per World
  event, the matched Polymarket event slug (or null), confidence and reason. **Labels only, no Polymarket
  prices** (Polymarket terms: API data is used live, not stored).
