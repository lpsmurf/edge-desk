import type { Idea, IdeaReason, Input } from "@edge-desk/core";

export const fmt = (x: number | null, digits = 3) => (x === null ? "–" : x.toFixed(digits));
export const fmtSigned = (x: number | null, digits = 3) =>
  x === null ? "–" : `${x > 0 ? "+" : ""}${x.toFixed(digits)}`;
export const fmtCash = (x: number) => `$${x.toFixed(2)}`;

export function fmtAge(sec: number | null): string {
  if (sec === null) return "–";
  if (sec < 120) return `${sec.toFixed(1)}s`;
  return `${Math.round(sec / 60)}m`;
}

/** Age in seconds of the oldest live (non-static) input from `source`; null if there is none. */
export function ageOf(idea: Idea, source: Input["source"], nowMs: number): number | null {
  const times = idea.inputs
    .filter((i) => i.source === source && !i.static)
    .map((i) => Date.parse(i.fetchedAt));
  if (times.length === 0) return null;
  return Math.max(0, (nowMs - Math.min(...times)) / 1000);
}

export function inputAge(input: Input, nowMs: number): string {
  if (input.static) return "fixed";
  return fmtAge(Math.max(0, (nowMs - Date.parse(input.fetchedAt)) / 1000));
}

export const REASON_LABEL: Record<IdeaReason, string> = {
  ok: "tradeable",
  "market-closed": "closed",
  "fixture-data": "fixture data",
  "stale-input": "stale",
  "no-open-price": "no open price",
  "too-close-to-expiry": "near expiry",
  "no-ask": "no ask",
  "no-reference": "no reference",
  "unverified-fees": "fees unverified",
  "below-threshold": "below threshold",
};

export const edgeClass = (x: number | null) =>
  x === null ? "text-dim" : x > 0 ? "text-accent" : "text-loss";

export const SOURCE_NAME: Record<Input["source"], string> = {
  world: "World",
  phoenix: "Phoenix",
  bookmaker: "Bookmaker",
  model: "Model",
};

/** "WXBTC60M-26DEC021900-60" -> "BTC 60m · 19:00 UTC"; unknown shapes fall back to the ticker. */
export function marketLabel(ticker: string): string {
  const m = /^WX([A-Z]+?)(\d+)M-\d{2}[A-Z]{3}\d{2}(\d{2})(\d{2})/.exec(ticker);
  return m ? `${m[1]} ${m[2]}m · ${m[3]}:${m[4]} UTC` : ticker;
}
