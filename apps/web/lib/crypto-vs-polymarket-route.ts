// GET /api/crypto-vs-polymarket: the committed World vs Polymarket summaries (`crypto-vs-polymarket`),
// one per window length. Aggregates only (Brier scores, counts, follow-trade results): no Polymarket prices
// are stored. Read-only, no network. A missing or malformed file is reported, never guessed.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CryptoReport } from "@edge-desk/recorder";

export const CROSS_VENUE_COMMAND =
  "pnpm --filter @edge-desk/recorder crypto-vs-polymarket --interval 1h --days 14";
const INTERVALS = ["1h", "15m"] as const;
const MAX_BYTES = 200 * 1024;

export type CryptoVsPolymarketResponse =
  | {
      available: true;
      reports: CryptoReport[];
      totalMarkets: number;
      worldBetterOn: number;
      comparisons: number;
    }
  | { available: false; reason: string; command: string };

function isReport(x: unknown): x is CryptoReport {
  const r = x as CryptoReport | null;
  const s = r?.overall;
  return (
    typeof r?.interval === "string" &&
    typeof r.days === "number" &&
    typeof s?.markets === "number" &&
    typeof s.brierWorld === "number" &&
    typeof s.brierPolymarket === "number" &&
    Array.isArray(s.follow) &&
    typeof r.byAsset === "object" &&
    r.byAsset !== null
  );
}

export async function handleCryptoVsPolymarketRequest(dir: string): Promise<CryptoVsPolymarketResponse> {
  const reports: CryptoReport[] = [];
  for (const i of INTERVALS) {
    try {
      const text = await readFile(join(dir, `crypto-vs-polymarket-${i}.json`), "utf8");
      if (text.length > MAX_BYTES) throw new Error("too large");
      const j: unknown = JSON.parse(text);
      if (isReport(j)) reports.push(j);
    } catch {
      // reported below when nothing is usable
    }
  }
  if (reports.length === 0)
    return {
      available: false,
      reason: "No World vs Polymarket summary is saved.",
      command: CROSS_VENUE_COMMAND,
    };
  // Count every (window, coin) comparison and how many World scored lower (better) on.
  let comparisons = 0;
  let worldBetterOn = 0;
  for (const r of reports) {
    for (const s of Object.values(r.byAsset)) {
      if (s.brierWorld === null || s.brierPolymarket === null) continue;
      comparisons++;
      if (s.brierWorld < s.brierPolymarket) worldBetterOn++;
    }
  }
  return {
    available: true,
    reports,
    totalMarkets: reports.reduce((a, r) => a + r.overall.markets, 0),
    worldBetterOn,
    comparisons,
  };
}
