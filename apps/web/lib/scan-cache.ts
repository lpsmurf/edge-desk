import { type Envelope, protocolFeeFromEnv, runScan } from "@edge-desk/recorder";

const TTL_MS = 5_000;
const ERROR_TTL_MS = 2_000;

type Entry = { settledAt: number; ok: boolean; value: Envelope | null; error: unknown };

/**
 * One scan at a time: callers share the in-flight promise until it settles, then a result is
 * reused for 5 s (counted from completion). A failure is remembered for at most 2 s.
 */
export function createScanCache(
  run: () => Promise<Envelope>,
  now: () => number = Date.now,
): () => Promise<Envelope> {
  let inFlight: Promise<Envelope> | null = null;
  let last: Entry | null = null;

  return () => {
    if (inFlight) return inFlight;
    if (last) {
      const age = now() - last.settledAt;
      if (last.ok && age < TTL_MS) return Promise.resolve(last.value as Envelope);
      if (!last.ok && age < ERROR_TTL_MS) return Promise.reject(last.error);
    }
    const p = run().then(
      (value) => {
        last = { settledAt: now(), ok: true, value, error: null };
        inFlight = null;
        return value;
      },
      (error: unknown) => {
        last = { settledAt: now(), ok: false, value: null, error };
        inFlight = null;
        throw error;
      },
    );
    inFlight = p;
    return p;
  };
}

/** Fixture World data unless WORLD_API_KEY is set; WORLD_PROTOCOL_FEE (if set) verifies fees. */
export const getScan = createScanCache(() => {
  const fee = protocolFeeFromEnv();
  return runScan({
    fixtures: !process.env.WORLD_API_KEY,
    ...(fee === undefined ? {} : { protocolFeePerContract: fee }),
  });
});
