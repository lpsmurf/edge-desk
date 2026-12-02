import { type Envelope, runScan } from "@edge-desk/recorder";

const TTL_MS = 5_000;

let cached: { at: number; fixtures: boolean; value: Promise<Envelope> } | null = null;

/** Fixture World data unless WORLD_API_KEY is set. One scan per 5 s, shared by all callers. */
export function getScan(): Promise<Envelope> {
  const fixtures = !process.env.WORLD_API_KEY;
  const now = Date.now();
  if (cached && cached.fixtures === fixtures && now - cached.at < TTL_MS) return cached.value;
  const value = runScan({ fixtures });
  const entry = { at: now, fixtures, value };
  cached = entry;
  // Never keep a failed scan around.
  value.catch(() => {
    if (cached === entry) cached = null;
  });
  return value;
}
