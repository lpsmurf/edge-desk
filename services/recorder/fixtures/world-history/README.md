# World hourly BTC Up/Down history (625 settled markets)

Two recordings, both read-only; nothing was traded.

## Backfill (589 markets, 2026-12-08)

`pnpm --filter @edge-desk/recorder world-backfill --days 30` (World REST API with the Keychain key:
`/api/v1/events` finalized + `/api/v1/market/<ticker>` + `/price-history`, resolution 300 s), recorded
2026-12-08 13:4x-14:10 UTC. It covers every settled hourly market that closed from 8 Nov to 8 Dec 2026,
except 95 markets from 13 Nov 06:00 to 16 Nov 22:00 UTC, for which World returns no price rows. Each file is
checked before it is written (ticker, finalized, 60-minute window, `result` agrees with open/close price,
rows inside the hour and in order, `0 <= bid <= ask <= 1`) and existing files are never overwritten.
Cross-check: the 28 markets that overlap the MCP copies below have identical prices; one row differs only in
`slotId` (by 2, the quirk noted below). `phoenix-btc-1m.json` was refetched for the whole span.

## First copies (36 markets, 2026-12-03)

Recorded 2026-12-03 between 18:46 and 19:00 UTC from World's MCP via PayBox, read-only
(`world_get_markets` + `world_market_prices`, resolution 300 s). Nothing was traded.

- Markets: `WXBTC60M-26DEC020600-60` through `WXBTC60M-26DEC031700-60` (every hour, Dec 2 06:00 to Dec 3 17:00 UTC; tickers name the opening hour).
- Each file: `{ticker, read_at, source, request, market, prices}`. `market` is the settled market (status `finalized`, `result`, `metadata.open_price`/`close_price` in 1e-11 USD); `prices` is the 5-minute top-of-book history for both sides (12 rows each).
- Outcomes: 13 yes, 23 no.

## How the copies were checked

The tool output was transcribed into files by agents (PayBox's MCP has no file export), so it was audited:

1. Every file: ticker and times match the request; `result` agrees with `close_price >= open_price`; the
   open price equals the "Price to beat" subtitle; mints match; rows are in time order inside the hour;
   `0 <= bid <= ask <= 1`; YES ask + NO bid within 5¢ of 1 (World's LP rule; it drifts up to ~3.5¢ near 0 or 1).
2. Four files (one or more per batch: `021000`, `022200`, `030500`, `030800`) were re-read live and diffed
   value by value: 192 prices, all identical.

Known real quirk: on 9 of 36 markets the last row's YES and NO `slotId` differ by 2 at the same `ts`;
the live re-read of `022200` returns the same, so it is World data, not a copying error.
