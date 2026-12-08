import { createPolymarketClient } from "@edge-desk/venue-polymarket";
import { createCrossVenueHandler } from "@/lib/cross-venue-route";
import { clientKey, createRateLimiter, rateLimitedResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store" };
const limit = createRateLimiter({ capacity: 30, windowMs: 60_000 });
const handle = createCrossVenueHandler(createPolymarketClient({ timeoutMs: 4_000 }));

export async function GET(req: Request) {
  const decision = limit(clientKey(req.headers));
  if (!decision.ok) return rateLimitedResponse(decision.retryAfterSec);
  const ticker = new URL(req.url).searchParams.get("ticker") ?? "";
  if (ticker.length > 40) return Response.json({ error: "ticker too long" }, { status: 400, headers });
  return Response.json(await handle(ticker), { headers });
}
