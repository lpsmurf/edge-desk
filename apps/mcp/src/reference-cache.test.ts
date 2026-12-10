import type { PhoenixReference } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import type { ReferenceSource } from "./handlers.js";
import { cachedReferenceSource } from "./reference-cache.js";

describe("shared Phoenix read cache", () => {
  it("one upstream read per asset within 2 s; the reference keeps its own read time", async () => {
    const clock = { now: 1_000_000 };
    let calls = 0;
    const inner: ReferenceSource = async (asset, nowMs, opts) => {
      calls += 1;
      expect(opts?.signal).toBeUndefined();
      return {
        spotUsd: 100,
        sigmaAnnual: 0.5,
        readAtMs: nowMs,
        source: `Phoenix ${asset}`,
      } as PhoenixReference;
    };
    const cached = cachedReferenceSource(inner, 2_000, () => clock.now);
    const a = await cached("BTC", clock.now, { signal: new AbortController().signal });
    clock.now += 1_500;
    const b = await cached("BTC", clock.now);
    expect(calls).toBe(1);
    // Same read time: freshness checks downstream see the real age, never a relabelled one.
    expect(b.readAtMs).toBe(a.readAtMs);
    await cached("SOL", clock.now);
    await cached("BTC", clock.now, { longVol: true });
    expect(calls).toBe(3);
    clock.now += 1_000;
    await cached("BTC", clock.now);
    expect(calls).toBe(4);
  });

  it("does not cache failures", async () => {
    let calls = 0;
    const cached = cachedReferenceSource(async () => {
      calls += 1;
      throw new Error("down");
    });
    await expect(cached("BTC", 0)).rejects.toThrow("down");
    await expect(cached("BTC", 0)).rejects.toThrow("down");
    expect(calls).toBe(2);
  });
});
