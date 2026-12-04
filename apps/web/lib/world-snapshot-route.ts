// GET /api/world-snapshot: the newest World MCP reading saved by `world-snapshot` (spec 011).
// Files are re-validated on every read; an invalid, oversized or unreadable file is skipped, never shown.
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseWorldMcpSnapshot, type WorldBookSide, type WorldMarketKind } from "@edge-desk/venue-world";

export const MAX_FILE_BYTES = 200 * 1024;

export type WorldSnapshotResponse =
  | { available: false }
  | {
      available: true;
      ticker: string;
      title: string;
      readAt: string;
      book: { yes: WorldBookSide | null; no: WorldBookSide | null };
      kind: WorldMarketKind;
      openPriceUsd?: number;
      source: string;
    };

type Found = Extract<WorldSnapshotResponse, { available: true }>;

async function readCapped(file: string): Promise<string | null> {
  const fh = await open(file, "r");
  try {
    if ((await fh.stat()).size > MAX_FILE_BYTES) return null;
    return await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
}

async function load(file: string): Promise<(Found & { readAtMs: number }) | null> {
  let input: unknown;
  try {
    const text = await readCapped(file);
    if (text === null) return null;
    input = JSON.parse(text);
  } catch {
    return null;
  }
  const readAt = (input as { read_at?: unknown } | null)?.read_at;
  const readAtMs = typeof readAt === "string" ? Date.parse(readAt) : Number.NaN;
  if (!Number.isFinite(readAtMs)) return null;
  const r = parseWorldMcpSnapshot(input, { nowMs: readAtMs + 1000 });
  if (!r.ok) return null;
  const s = r.snapshot;
  const iso = new Date(s.readAtMs).toISOString();
  return {
    available: true,
    ticker: s.ticker,
    title: s.title,
    readAt: iso,
    book: s.book,
    kind: s.kind,
    ...(s.openPriceUsd !== undefined ? { openPriceUsd: s.openPriceUsd } : {}),
    source: `World MCP (via PayBox), recorded ${iso}`,
    readAtMs: s.readAtMs,
  };
}

export async function handleWorldSnapshotRequest(dir: string): Promise<WorldSnapshotResponse> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json"));
  } catch {
    return { available: false };
  }
  let best: (Found & { readAtMs: number }) | null = null;
  for (const n of names) {
    const f = await load(join(dir, n));
    if (f && (!best || f.readAtMs > best.readAtMs)) best = f;
  }
  if (!best) return { available: false };
  const { readAtMs: _drop, ...out } = best;
  return out;
}
