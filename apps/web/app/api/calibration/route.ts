import { parseLedger, summarizeLedger } from "@edge-desk/core";
import { calibrationLedgerPath, displayPath, readLedgerText } from "@edge-desk/recorder";
import type { CalibrationResponse } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  // Canonical path is resolved from the recorder package (repo-root data/), not from cwd.
  const file = calibrationLedgerPath();
  const text = await readLedgerText(file);
  let body: CalibrationResponse;
  if (text === "") {
    body = {
      available: false,
      reason: `No calibration ledger at ${displayPath(file)}. Create it with: pnpm --filter @edge-desk/recorder calibrate`,
    };
  } else {
    const { events } = parseLedger(text);
    const { table } = summarizeLedger(events).calibration;
    const buckets = table
      .filter((r) => r.count > 0 && r.meanP !== null && r.realizedRate !== null)
      .map((r) => ({
        lo: r.lo,
        hi: r.hi,
        predicted: r.meanP as number,
        realized: r.realizedRate as number,
        count: r.count,
      }));
    body = { available: true, buckets, source: displayPath(file) };
  }
  return Response.json(body, { headers: { "cache-control": "no-store" } });
}
