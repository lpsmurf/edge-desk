# World positions fixtures

- `world_positions.empty.json`: real `world_positions` response for the user's wallet, read-only via PayBox on 2026-12-03T23:04Z (wallet address redacted). The wallet held no World positions, so the shape of a filled `positions`/`items` row is **not verified**.
- `world_filter_outcome_mints` returns `{ "markets": [ <market objects> ] }`, using the same market object as `world_get_markets`. Verified 2026-12-03 23:05Z for the YES mint of `WXBTCYR-26LOW-B45K` and the NO mint of `WXBTC60M-26DEC031600-60`. Tests compose that response from the verbatim market fixtures in `../` instead of retyping it.
- Live values seen in that read: `WXBTCYR-26LOW-B45K` yesBid 0.30748653 / yesAsk 0.32279459, closeTime 1798750800 (2026-12-31 21:00 UTC, before year end), status active.
