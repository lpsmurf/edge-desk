// Read-only live-data spike. Run: pnpm --filter @edge-desk/venue-phoenix spike
// REST only (no WebSocket), so the process exits on its own. No keys, no signing.
import { createPhoenixReader } from "../src/client.ts";

const reader = createPhoenixReader();

for (const symbol of ["SOL", "BTC"]) {
  const snap = await reader.getMarketSnapshot(symbol);
  console.log(JSON.stringify(snap));
  const candles = await reader.getRecentCandles(symbol, "1h", 5);
  for (const c of candles) console.log(`  ${symbol} 1h`, new Date(c.t).toISOString(), c.o, c.h, c.l, c.c);
}
