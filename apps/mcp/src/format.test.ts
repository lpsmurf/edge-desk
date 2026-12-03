import type { Idea } from "@edge-desk/core";
import { describe, expect, it } from "vitest";
import { ideaRow } from "./format.js";

const base = {
  id: "X:YES:buy",
  price: 0.5,
  fairProbability: 0.6,
  netEdge: 0.1,
  actionable: true,
  reason: "ok",
  fees: { unverified: [] as string[] },
  inputs: [
    { source: "phoenix", fetchedAt: "2026-12-02T00:00:00.000Z" },
    { source: "world", fetchedAt: "2026-12-02T00:00:05.000Z" },
    { source: "world", fetchedAt: "2026-12-01T00:00:00.000Z", static: true },
  ],
} as unknown as Idea;
const now = Date.parse("2026-12-02T00:00:10.000Z");

describe("ideaRow", () => {
  it("shows input ages", () => {
    const r = ideaRow(base, now);
    expect(r).toContain("phx 10s");
    expect(r).toContain("world 5s");
    expect(r).not.toContain("⚠");
  });
  it("warns on unverified fees", () => {
    const i = { ...base, fees: { unverified: ["worldProtocol"] } } as unknown as Idea;
    expect(ideaRow(i, now)).toContain("⚠ unverified fees: worldProtocol");
  });
});
