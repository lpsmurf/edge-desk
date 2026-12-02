# Research: World fair-value scanner

## Decisions

| Decision | Choice | Why | Alternatives rejected |
|---|---|---|---|
| Up/Down model | Driftless log-normal, TWAP-adjusted variance | Simple, explainable on a slide, correct sign and limits; drift is negligible over ≤ 60 min | Jump-diffusion (no time to calibrate); empirical bucket model (needs weeks of data) |
| Reference price | Phoenix mark price | Same asset, sponsor's product, public, no auth (verified 2 Dec, `getLatestMarketStats`) | Chainlink Data Streams directly (needs access); Binance (off-Solana, not a judge) |
| Volatility | Realized, 1-min candles, last 120 min, 10% floor | Responsive to the current regime | Implied vol (no Solana options market with depth) |
| World access | REST with `x-api-key`, base `https://api.world.xyz` | Documented; same calls the docs recipes use | Reading program accounts directly (more work, same data) |
| Before the World key arrives | Fixtures shaped exactly like the docs' examples | Unblocks core and UI work | Waiting |
| Sports odds | Provider used by `polysharp` (OddsPapi, Pinnacle lines) | Code exists | Scraping (fragile, ToS risk) |

## Verified facts (2 Dec 2026)

- Phoenix public reads: `PhoenixHttpClient.api.markets().getLatestMarketStats(sym)`, `api.candles().getCandlesV2(sym, {timeframe, from, to, limit})`. Newest candle is partial (`isFinal: false`). `indexPrice` = Phoenix `oracle_price`.
- World Up/Down: YES iff close ≥ open; BTC/ETH/SOL/HYPE/XRP 5/15/60-minute markets settle on Chainlink 60 s TWAP; prices are u64 in 1e-11 USD; series ticker `WX{SYMBOL}{N}M`.
- World platform fee: `k·p·(1−p)·c`, `k = platformFeeScale/1000`, paid in CASH to an existing CASH token account.

## Open questions (tracked, not blocking)

1. World protocol fee: not on the fees page. Confirm from a real `/order` quote once the key arrives; until then a parameter flagged "unverified".
2. Phoenix candle timeframes: confirm `1m` is accepted by `getCandlesV2`.
3. Phoenix mark vs Chainlink basis: measured in spec 002 recorded run.
4. World orderbook depth endpoint shape: confirm with live data (fixtures assume docs' `market-orderbook` shape).
