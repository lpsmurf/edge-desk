# World MCP fixtures

Recorded 2026-12-03 from read-only World tools through PayBox (`world_get_markets`, `world_orderbook`).
Saved byte-for-byte as returned. `world_orderbook` returns top of book only per side: bid, ask, bidQty,
askQty (contracts), slotId, ts (Unix s). `ts` 1796313602 = 2026-12-03 15:00:02 UTC.
Hourly market orderbook was recorded just after close, so both sides are null; a live hourly book is
added when the next market opens.

Live hourly book: `WXBTC60M-26DEC031600-60` at ts 1796313708 (15:01:48 UTC), about 108 s after open: YES 0.423/0.715, NO 0.285/0.577, ~$10 per side. Spread ~29¢.
