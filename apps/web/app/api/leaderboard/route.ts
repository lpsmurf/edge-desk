import { leaderboardPath } from "@edge-desk/recorder";
import { handleLeaderboardRequest } from "@/lib/leaderboard-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const { status, body } = await handleLeaderboardRequest(leaderboardPath());
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
