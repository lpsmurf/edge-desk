import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleWorldSnapshotRequest, MAX_FILE_BYTES } from "./world-snapshot-route";

const fx = (name: string): any =>
  JSON.parse(
    readFileSync(new URL(`../../../packages/venue-world/fixtures/mcp/${name}.json`, import.meta.url), "utf8"),
  );
const input = (readAt: string) => ({
  market: fx("WXBTCYR-26LOW-B45K.market"),
  orderbook: fx("WXBTCYR-26LOW-B45K.orderbook"),
  read_at: readAt,
});

describe("handleWorldSnapshotRequest", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "edge-wsr-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("is unavailable for a missing or empty dir", async () => {
    expect(await handleWorldSnapshotRequest(join(dir, "nope"))).toEqual({ available: false });
    expect(await handleWorldSnapshotRequest(dir)).toEqual({ available: false });
  });

  it("returns the newest valid snapshot by read_at", async () => {
    writeFileSync(join(dir, "a.json"), JSON.stringify(input("2026-12-03T15:00:05Z")));
    writeFileSync(join(dir, "b.json"), JSON.stringify(input("2026-12-03T15:30:00Z")));
    const r = await handleWorldSnapshotRequest(dir);
    expect(r).toMatchObject({
      available: true,
      ticker: "WXBTCYR-26LOW-B45K",
      kind: "barrier-low",
      readAt: "2026-12-03T15:30:00.000Z",
      source: "World MCP (via PayBox), recorded 2026-12-03T15:30:00.000Z",
    });
    expect(r.available && r.book.yes?.ask).toBe(0.25265148);
  });

  it("skips invalid, non-JSON and oversized files", async () => {
    const bad = input("2026-12-03T16:00:00Z");
    bad.orderbook.yesMint = "different";
    writeFileSync(join(dir, "bad.json"), JSON.stringify(bad));
    writeFileSync(join(dir, "junk.json"), "{");
    writeFileSync(
      join(dir, "big.json"),
      JSON.stringify({ ...input("2026-12-03T17:00:00Z"), pad: "x".repeat(MAX_FILE_BYTES) }),
    );
    writeFileSync(join(dir, "ok.json"), JSON.stringify(input("2026-12-03T15:00:05Z")));
    const r = await handleWorldSnapshotRequest(dir);
    expect(r.available && r.readAt).toBe("2026-12-03T15:00:05.000Z");
  });

  it("is unavailable when every file is invalid", async () => {
    writeFileSync(join(dir, "junk.json"), "[]");
    expect(await handleWorldSnapshotRequest(dir)).toEqual({ available: false });
  });
});
