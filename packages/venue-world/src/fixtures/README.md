# World fixtures

Hand-built (no API key existed yet) by copying the documented shapes. Values are invented but plausible.
Replace with captured live payloads once `WORLD_API_KEY` exists. Fields not documented as read by us are included only where the data-model page lists them.

| File | Shape source |
| - | - |
| `events-updown-open-price.json` | `GET /api/v1/events?...withNestedMarkets=true` ([events API](https://docs.world.xyz/api/events/events.md), [data model](https://docs.world.xyz/concepts/data-model.md)); Up/Down metadata (`feed_id_hex`, `strike_period`, `open_price`, `close_price`) and ticker format from [up-down.md](https://docs.world.xyz/concepts/market-types/up-down.md). `open_price` is `6762362460458000` = $67,623.62 (the docs' worked example). |
| `events-updown-no-open-price.json` | Same, with `open_price: null` (window not yet opened). |
| `events-match-result.json` | Events API + [sports-match-result.md](https://docs.world.xyz/concepts/market-types/sports-match-result.md): event metadata `team_a_code`, `team_b_code`, `kickoff_time_ms`; market metadata `team` (code or `DRAW`), `league`. Three markets (ARG, SUI, DRAW). |
| `orderbook-both-sides.json` | `GET /api/v1/market/{ticker}/orderbook` ([market-orderbook.md](https://docs.world.xyz/api/markets/market-orderbook.md)); `PriceSnapshot` fields from the data model: `ts`, `slotId`, `bid`, `ask`, `bidQty`, `askQty`. |
| `orderbook-no-bids.json` | Same; `bid`/`bidQty` null on YES (the schema allows null per side). |

Mints are placeholders, not real base58 addresses.
