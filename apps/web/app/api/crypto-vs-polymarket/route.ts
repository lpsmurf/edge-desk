import { crossVenueReportDir } from "@edge-desk/recorder";
import { handleCryptoVsPolymarketRequest } from "@/lib/crypto-vs-polymarket-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const body = await handleCryptoVsPolymarketRequest(crossVenueReportDir());
  return Response.json(body, { headers: { "cache-control": "no-store" } });
}
