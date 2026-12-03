import type { SignalDirection } from "@edge-desk/core";

export interface AltfinsSignal {
  symbol: string;
  direction: SignalDirection;
  signalKey: string;
  signalName: string;
  lastPrice: number | null;
  /** ms since epoch (from the ISO `ts` field) */
  tsMs: number;
}

export interface ParsedSignals {
  signals: AltfinsSignal[];
  /** Lines that were blank-free but unusable (bad JSON, missing or invalid fields). */
  badLines: number;
}

/** Tolerant JSONL parse: bad lines are skipped and counted, never thrown. */
export function parseSignals(text: string): ParsedSignals {
  const signals: AltfinsSignal[] = [];
  let badLines = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      badLines++;
      continue;
    }
    const s = toSignal(raw);
    if (s) signals.push(s);
    else badLines++;
  }
  return { signals, badLines };
}

function toSignal(raw: unknown): AltfinsSignal | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const { symbol, direction, signalKey, signalName, ts } = r;
  if (typeof symbol !== "string" || symbol === "") return null;
  if (direction !== "BULLISH" && direction !== "BEARISH") return null;
  if (typeof signalKey !== "string" || signalKey === "") return null;
  if (typeof ts !== "string") return null;
  const tsMs = Date.parse(ts);
  if (!Number.isFinite(tsMs)) return null;
  const price =
    typeof r.lastPrice === "string" || typeof r.lastPrice === "number" ? Number(r.lastPrice) : Number.NaN;
  return {
    symbol,
    direction,
    signalKey,
    signalName: typeof signalName === "string" && signalName !== "" ? signalName : signalKey,
    lastPrice: Number.isFinite(price) ? price : null,
    tsMs,
  };
}
