import { existsSync } from "node:fs";
import path from "node:path";
import type { CalibrationResponse } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The apps/web dev/start cwd is apps/web; the ledger lives at the repo root.
const ledgerPath = () =>
  process.env.CALIBRATION_LEDGER || path.resolve(process.cwd(), "../../data/calibration.jsonl");

export async function GET() {
  const file = ledgerPath();
  let body: CalibrationResponse;
  if (!existsSync(/* turbopackIgnore: true */ file)) {
    body = { available: false, reason: "No calibration ledger found yet." };
  } else {
    // TODO(spec 002): `calibrationTable` lives on branch 002 and is not in core on this branch.
    // Once it merges: parse `file` (JSONL), call calibrationTable(entries), return
    // { available: true, buckets, source: file }. Do not copy the code across branches.
    body = { available: false, reason: "Calibration table not wired yet (spec 002)." };
  }
  return Response.json(body, { headers: { "cache-control": "no-store" } });
}
