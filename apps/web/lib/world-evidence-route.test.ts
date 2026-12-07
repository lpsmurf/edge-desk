import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { worldHistoryDir } from "@edge-desk/recorder";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  calibrationReading,
  handleWorldCalibrationRequest,
  handleWorldMmSimRequest,
  type MmSimRunSummary,
} from "./world-evidence-route";

const dir = worldHistoryDir();

describe("handleWorldCalibrationRequest", () => {
  it("reproduces `world-calibration --basis=open` from the committed recordings", async () => {
    const { status, body } = await handleWorldCalibrationRequest(dir);
    expect(status).toBe(200);
    if (!body.available) throw new Error(body.reason);
    expect(body.label).toBe(
      "recorded World quotes, 36 markets, 2026-12-02 to 2026-12-03; basis open-minute (per market, known at open)",
    );
    expect(body.kind).toBe("backtest");
    expect(body.source).toBe("services/recorder/fixtures/world-history");
    expect(body.markets).toBe(36);
    expect(body.smallSample).toBe(false);
    expect(body.minMarkets).toBe(30);
    expect(body.rowsScored).toBe(432);
    expect(body.rowsSkipped).toEqual({ missingQuote: 0, missingModel: 0 });
    expect(body.all.brierModel).toBeCloseTo(0.1299, 4);
    expect(body.all.brierWorld).toBeCloseTo(0.1329, 4);
    expect(body.nonWide.brierModel).toBeCloseTo(0.0314, 4);
    expect(body.nonWide.brierWorld).toBeCloseTo(0.033, 4);
    expect(body.brierModelNoBasis).toBeCloseTo(0.1725, 4);
    expect(body.basis.n).toBe(36);
    expect(body.basis.mean).toBeCloseTo(76.0, 1);
    expect(body.basis.sd).toBeCloseTo(33.1, 1);
    expect(body.all.bucketsModel).toHaveLength(10);
    expect(body.all.bucketsWorld).toHaveLength(10);
    expect(body.all.bucketsModel[0]).toMatchObject({ lo: 0, count: 91 });
    expect(body.all.bucketsWorld[0]).toMatchObject({ lo: 0, count: 85 });
    expect(body.all.clvLastRow).toMatchObject({ n: 134, toward: 76, away: 58 });
    expect(body.recordedFrom).toBe("2026-12-03T18:46:18Z");
    expect(body.recordedTo).toBe("2026-12-03T18:50:19Z");
    expect(body.phoenix.fetchedAt).toBe("2026-12-03T18:55:29.216Z");
    expect(body.reading).toBe("Level with World, not better; 36 markets is too small to claim a difference.");
  });

  it("serves the cached result on repeat calls", async () => {
    const a = await handleWorldCalibrationRequest(dir);
    const b = await handleWorldCalibrationRequest(dir);
    expect(b.body).toBe(a.body);
  });
});

describe("handleWorldMmSimRequest", () => {
  const run = (runs: MmSimRunSummary[], k: number, share: number | null) =>
    runs.find((r) => Math.abs(r.k - k) < 1e-9 && r.captureShare === share) as MmSimRunSummary;

  it("reproduces `world-mm-sim` from the committed recordings", async () => {
    const { status, body } = await handleWorldMmSimRequest(dir);
    expect(status).toBe(200);
    if (!body.available) throw new Error(body.reason);
    expect(body.label).toBe("simulation, recorded World data, 36 markets, 2026-12-02 to 2026-12-03");
    expect(body.kind).toBe("simulation");
    expect(body.runs).toHaveLength(12);
    expect([...new Set(body.runs.map((r) => r.k))]).toEqual([0.2, 0.4, 0.8]);
    const cross = run(body.runs, 0.4, null);
    expect(cross.fillRule).toBe("cross");
    expect(cross.totals.avgSpreadOurs).toBeCloseTo(0.122, 3);
    expect(cross.totals.avgSpreadWorld).toBeCloseTo(0.217, 3);
    expect(cross.totals.pnlUsd).toBeCloseTo(-91.41, 2);
    expect(cross.totals.spreadCaptureUsd).toBeCloseTo(56.28, 2);
    expect(cross.totals.inventoryPnlUsd).toBeCloseTo(-147.69, 2);
    expect(cross.totals.fills).toBe(80);
    expect(run(body.runs, 0.4, 1).totals.pnlUsd).toBeCloseTo(136.24, 2);
    expect(run(body.runs, 0.2, null).totals.pnlUsd).toBeCloseTo(-154.29, 2);
    expect(run(body.runs, 0.8, 1).totals.pnlUsd).toBeCloseTo(111.3, 2);
    expect(body.fillRuleNotes.cross).toMatch(/NEXT recorded row/);
    expect(body.fillRuleNotes.volume).toMatch(/^Assumption/);
    expect(body.dataFrom).toBe("2026-12-02T06:04:59.000Z");
    expect(body.dataTo).toBe("2026-12-03T17:59:59.000Z");
    expect(body.recordedFrom).toBe("2026-12-03T18:46:18Z");
    expect(body.phoenix.fetchedAt).toBe("2026-12-03T18:55:29.216Z");
  });
});

describe("missing recordings", () => {
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "edge-wev-"));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("is 404 with the reproducing command, without an absolute path", async () => {
    for (const handle of [handleWorldCalibrationRequest, handleWorldMmSimRequest]) {
      const { status, body } = await handle(join(tmp, "nope"));
      expect(status).toBe(404);
      expect(body.available).toBe(false);
      if (!body.available) {
        expect(body.reason).not.toContain(tmp);
        expect(body.command).toMatch(/^pnpm --filter @edge-desk\/recorder world-/);
      }
    }
  });

  it("is 404 when the Phoenix candles file is missing", async () => {
    const name = readdirSync(dir).find((n) => n.startsWith("WXBTC")) as string;
    copyFileSync(join(dir, name), join(tmp, name));
    const { status } = await handleWorldCalibrationRequest(tmp);
    expect(status).toBe(404);
  });
});

describe("calibrationReading", () => {
  const r = (m: number, w: number, markets = 36) => ({
    markets,
    minMarkets: 30,
    all: { brierModel: m, brierWorld: w },
  });
  it("makes no claim below the market minimum or on a close score", () => {
    expect(calibrationReading(r(0.1, 0.2, 12))).toBe("Small sample (12 markets), no claim.");
    expect(calibrationReading(r(0.1299, 0.1329))).toMatch(/^Level with World/);
    expect(calibrationReading(r(0.1, 0.13))).toMatch(/^Model scores better/);
    expect(calibrationReading(r(0.15, 0.13))).toMatch(/^World's mid scores better/);
    expect(
      calibrationReading({ markets: 0, minMarkets: 30, all: { brierModel: null, brierWorld: null } }),
    ).toBe("Not enough scored rows to compare.");
  });
});

describe("evidence routes never leak absolute paths", () => {
  it("answers an unreadable recordings path with fixed text", async () => {
    const parent = mkdtempSync(join(tmpdir(), "edge-evidence-"));
    const notADir = join(parent, "file-not-dir");
    copyFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith(".json")) as string), notADir);
    try {
      const { status, body } = await handleWorldCalibrationRequest(notADir);
      expect(status).toBe(404);
      expect(JSON.stringify(body)).not.toContain(parent);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
