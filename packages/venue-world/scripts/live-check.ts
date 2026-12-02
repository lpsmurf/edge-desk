import { createWorldClient, WorldError } from "../src/index.js";

if (!process.env.WORLD_API_KEY) {
  console.log("WORLD_API_KEY not set");
  process.exit(0);
}

try {
  const markets = await createWorldClient().listActiveMarkets("WXBTC60M");
  console.log(`${markets.length} active WXBTC60M markets`);
  for (const m of markets) {
    console.log(`${m.ticker}  closes ${m.closeTime}  open price ${m.openPriceUsd ?? "not published"}`);
  }
} catch (err) {
  console.error(err instanceof WorldError ? `${err.kind}: ${err.message}` : err);
  process.exit(1);
}
