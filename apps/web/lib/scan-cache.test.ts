import type { Envelope } from "@edge-desk/recorder";
import { describe, expect, it, vi } from "vitest";
import { createScanCache } from "./scan-cache";

const env = (n: number): Envelope => ({
  dataMode: "fixture",
  generatedAt: String(n),
  notes: [],
  ideas: [],
  coverage: { series: [], ok: [], failed: [], skippedMarkets: 0 },
  errors: [],
});

describe("scan cache", () => {
  it("shares the in-flight scan and starts the TTL at completion", async () => {
    let t = 0;
    let release!: () => void;
    const run = vi.fn(
      () =>
        new Promise<Envelope>((res) => {
          release = () => res(env(run.mock.calls.length));
        }),
    );
    const get = createScanCache(run, () => t);
    const a = get();
    t = 8_000; // slower than the TTL: still one scan
    const b = get();
    expect(run).toHaveBeenCalledTimes(1);
    release();
    expect(await a).toBe(await b);
    t = 12_000; // 4 s after completion: cached
    await get();
    expect(run).toHaveBeenCalledTimes(1);
    t = 13_001; // > 5 s after completion
    const c = get();
    expect(run).toHaveBeenCalledTimes(2);
    release();
    await c;
  });

  it("remembers a failure for under 2 s only", async () => {
    let t = 0;
    const run = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(env(2));
    const get = createScanCache(run, () => t);
    await expect(get()).rejects.toThrow("boom");
    t = 1_000;
    await expect(get()).rejects.toThrow("boom");
    expect(run).toHaveBeenCalledTimes(1);
    t = 2_001;
    await expect(get()).resolves.toBeDefined();
    expect(run).toHaveBeenCalledTimes(2);
  });
});
