import { leaderboardFixturePath, leaderboardPath } from "@edge-desk/recorder";
import { handleLeaderboardRequest, pickLeaderboardFile } from "@/lib/leaderboard-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const file = pickLeaderboardFile(leaderboardPath(), leaderboardFixturePath());
  const { status, body } = await handleLeaderboardRequest(file);
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
