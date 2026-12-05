import { worldHistoryDir } from "@edge-desk/recorder";
import { handleWorldMmSimRequest } from "@/lib/world-evidence-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const { status, body } = await handleWorldMmSimRequest(worldHistoryDir());
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
