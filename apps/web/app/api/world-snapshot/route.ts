import { worldSnapshotDir } from "@edge-desk/recorder";
import { handleWorldSnapshotRequest } from "@/lib/world-snapshot-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const body = await handleWorldSnapshotRequest(worldSnapshotDir());
  return Response.json(body, { headers: { "cache-control": "no-store" } });
}
