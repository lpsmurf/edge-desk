import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crossVenueReportDir } from "@edge-desk/recorder";
import { describe, expect, it } from "vitest";
import { handleCryptoVsPolymarketRequest } from "./crypto-vs-polymarket-route";

describe("handleCryptoVsPolymarketRequest", () => {
  it("serves the committed hourly and 15-minute summaries", async () => {
    const r = await handleCryptoVsPolymarketRequest(crossVenueReportDir());
    if (!r.available) throw new Error(r.reason);
    expect(r.reports.map((x) => x.interval)).toEqual(["1h", "15m"]);
    expect(r.totalMarkets).toBe(1342 + 1152);
    expect(r.comparisons).toBe(8);
    expect(r.worldBetterOn).toBe(8);
    expect(r.reports[0]?.overall.brierWorld).toBeCloseTo(0.1499, 4);
    expect(r.reports[0]?.overall.brierPolymarket).toBeCloseTo(0.1534, 4);
    expect(r.reports.every((x) => x.overall.settlementMismatches === 0)).toBe(true);
  });
  it("reports a missing or malformed summary instead of guessing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cvp-"));
    expect(await handleCryptoVsPolymarketRequest(dir)).toMatchObject({ available: false });
    await writeFile(join(dir, "crypto-vs-polymarket-1h.json"), '{"interval":"1h"}');
    expect(await handleCryptoVsPolymarketRequest(dir)).toMatchObject({ available: false });
  });
});
