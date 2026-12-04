import { ScanError } from "@edge-desk/recorder";
import { describe, expect, it, vi } from "vitest";

let failWith: unknown;
vi.mock("@/lib/scan-cache", () => ({
  getScan: async () => {
    throw failWith;
  },
}));

const { GET } = await import("../app/api/ideas/route");

describe("GET /api/ideas", () => {
  it("returns the fixed 'scan failed' message, never the error text", async () => {
    failWith = new Error("ENOENT: open '/Users/someone/secret/path' token=abc");
    const res = await GET();
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body).toEqual({ error: "scan failed" });
    expect(JSON.stringify(body)).not.toMatch(/ENOENT|secret|token/);
  });

  it("keeps the ScanError coverage but not its message", async () => {
    const coverage = { series: ["S"], ok: [], failed: [], skippedMarkets: 0 };
    failWith = new ScanError("every series failed: /abs/path", coverage);
    const res = await GET();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "scan failed", coverage });
  });
});
