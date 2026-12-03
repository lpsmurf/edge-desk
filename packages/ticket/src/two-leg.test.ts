import { describe, expect, it } from "vitest";
import {
  canSubmit,
  createTwoLegTicket,
  LEG_ORDER,
  nextLeg,
  updateLeg,
  WORLD_KEY_MISSING,
} from "./two-leg.js";

const ready = (walletSignsAll = false) =>
  createTwoLegTicket({ worldAvailable: true, hedgeAvailable: true, walletSignsAll });

describe("two-leg ticket", () => {
  it("without a World key the World leg is unavailable and nothing is sent", () => {
    const t = createTwoLegTicket({ worldAvailable: false, hedgeAvailable: true, walletSignsAll: true });
    expect(t.world).toMatchObject({ status: "unavailable", reason: WORLD_KEY_MISSING });
    expect(canSubmit(t)).toBe(false);
    expect(nextLeg(t)).toBeNull();
    expect(() => updateLeg(t, "world", "sent")).toThrow();
  });

  it("orders World first, then the hedge", () => {
    expect(LEG_ORDER).toEqual(["world", "hedge"]);
    let t = ready();
    expect(canSubmit(t)).toBe(true);
    expect(t.signMode).toBe("sequential");
    expect(nextLeg(t)).toBe("world");
    expect(() => updateLeg(t, "hedge", "sent", { signature: "h" })).toThrow(/after the World leg/);
    t = updateLeg(t, "world", "awaiting-signature");
    expect(nextLeg(t)).toBeNull();
    expect(() => updateLeg(t, "hedge", "awaiting-signature")).toThrow();
    t = updateLeg(t, "world", "sent", { signature: "w" });
    expect(nextLeg(t)).toBe("hedge");
    t = updateLeg(t, "hedge", "sent", { signature: "h" });
    expect(t.hedge.signature).toBe("h");
    expect(nextLeg(t)).toBeNull();
  });

  it("a failed or rejected World leg skips the hedge", () => {
    for (const status of ["failed", "rejected"] as const) {
      const t = updateLeg(ready(), "world", status, { reason: "x" });
      expect(t.hedge.status).toBe("skipped");
      expect(nextLeg(t)).toBeNull();
      expect(() => updateLeg(t, "hedge", "sent")).toThrow();
    }
  });

  it("sign-all puts both legs in one prompt but still sends World first", () => {
    let t = ready(true);
    expect(t.signMode).toBe("sign-all");
    t = updateLeg(t, "world", "awaiting-signature");
    t = updateLeg(t, "hedge", "awaiting-signature");
    expect(t.hedge.status).toBe("awaiting-signature");
    expect(() => updateLeg(t, "hedge", "sent")).toThrow();
    t = updateLeg(t, "world", "sent", { signature: "w" });
    t = updateLeg(t, "hedge", "confirmed", { signature: "h" });
    expect(t.hedge.status).toBe("confirmed");
  });
});

describe("sign-all rejection", () => {
  it("skips a hedge already in the same prompt", () => {
    let t = updateLeg(ready(true), "world", "awaiting-signature");
    t = updateLeg(t, "hedge", "awaiting-signature");
    t = updateLeg(t, "world", "rejected");
    expect(t.hedge.status).toBe("skipped");
  });
});
