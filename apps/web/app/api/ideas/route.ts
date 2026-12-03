import { ScanError } from "@edge-desk/recorder";
import { getScan } from "@/lib/scan-cache";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store" };

export async function GET() {
  try {
    return Response.json(await getScan(), { headers });
  } catch (err) {
    // ScanError: every World series failed; its coverage says which and why.
    return Response.json(
      {
        error: err instanceof Error ? err.message : "scan failed",
        ...(err instanceof ScanError ? { coverage: err.coverage } : {}),
      },
      { status: 502, headers },
    );
  }
}
