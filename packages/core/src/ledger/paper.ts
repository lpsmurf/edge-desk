import type { Idea } from "../types.js";
import type { EntryClosedEvent, EntryOpenedEvent, LedgerEvent } from "./events.js";

/** Paper entries are voided when still unresolved this long after they opened. */
export const VOID_AFTER_MS = 24 * 60 * 60 * 1000;

export interface PaperEntry {
  opened: EntryOpenedEvent;
  closed: boolean;
}

/** All entries ever opened, keyed `marketTicker:outcome`. Closed entries stay so they are never reopened. */
export interface PaperState {
  entries: Readonly<Record<string, PaperEntry>>;
}

export const emptyPaperState = (): PaperState => ({ entries: {} });

export const entryKey = (marketTicker: string, outcome: string): string => `${marketTicker}:${outcome}`;

/** Rebuild state from ledger events (restart recovery). Other event types are ignored. */
export function paperStateFromEvents(events: readonly LedgerEvent[]): PaperState {
  const entries: Record<string, PaperEntry> = {};
  for (const e of events) {
    if (e.type === "entry-opened") {
      entries[entryKey(e.marketTicker, e.outcome)] = { opened: e, closed: false };
    } else if (e.type === "entry-closed") {
      const entry = entries[entryKey(e.marketTicker, e.outcome)];
      if (entry) entries[entryKey(e.marketTicker, e.outcome)] = { ...entry, closed: true };
    }
  }
  return { entries };
}

export const openEntries = (state: PaperState): EntryOpenedEvent[] =>
  Object.values(state.entries)
    .filter((e) => !e.closed)
    .map((e) => e.opened);

export interface PaperResult {
  state: PaperState;
  events: LedgerEvent[];
}

/**
 * Open at most one entry per marketTicker:outcome for ideas that are actionable and built from live data.
 * Entry price is the ask; contracts = suggestedStakeCash / (ask + fees per contract). Fixture ideas never open.
 */
export function applyScan(state: PaperState, ideas: readonly Idea[], nowMs: number): PaperResult {
  const entries = { ...state.entries };
  const events: LedgerEvent[] = [];
  for (const idea of ideas) {
    if (!idea.actionable || idea.dataMode !== "live" || idea.price === null) continue;
    const key = entryKey(idea.marketTicker, idea.outcome);
    if (entries[key]) continue;
    const cost = idea.price + idea.fees.total;
    const contracts = idea.suggestedStakeCash / cost;
    if (!(cost > 0) || !Number.isFinite(contracts) || contracts <= 0) continue;
    const opened: EntryOpenedEvent = {
      v: 1,
      type: "entry-opened",
      ts: new Date(nowMs).toISOString(),
      source: "world",
      ideaId: idea.id,
      marketTicker: idea.marketTicker,
      outcome: idea.outcome,
      price: idea.price,
      feePerContract: idea.fees.total,
      contracts,
    };
    entries[key] = { opened, closed: false };
    events.push(opened);
  }
  return { state: { entries }, events };
}

export interface Resolution {
  marketTicker: string;
  /** YES outcome won (Up/Down: close ≥ open). NO wins otherwise. */
  yesWon: boolean;
  /** ISO-8601, becomes the close event's ts */
  resolvedAt: string;
  /** Last World mid per outcome name before close; null or absent when unknown. */
  lastMidBeforeClose: Record<string, number | null>;
  /** "live" when seen by the running recorder, "backfill" when found after a restart. */
  resolvedBy?: "live" | "backfill";
}

/** Net PnL in cash: (payout − price − fees) × contracts. */
export const entryPnl = (payout: number, price: number, fee: number, contracts: number): number =>
  (payout - price - fee) * contracts;

/** Close every open entry of the resolved market: payout 1 for the winning outcome, else 0. */
export function applyResolution(state: PaperState, res: Resolution): PaperResult {
  const entries = { ...state.entries };
  const events: LedgerEvent[] = [];
  for (const [key, entry] of Object.entries(state.entries)) {
    const o = entry.opened;
    if (entry.closed || o.marketTicker !== res.marketTicker) continue;
    const payout = (o.outcome === "YES") === res.yesWon ? 1 : 0;
    const mid = res.lastMidBeforeClose[o.outcome];
    const closed: EntryClosedEvent = {
      v: 1,
      type: "entry-closed",
      ts: res.resolvedAt,
      source: "world",
      ideaId: o.ideaId,
      marketTicker: o.marketTicker,
      outcome: o.outcome,
      payout,
      pnl: entryPnl(payout, o.price, o.feePerContract, o.contracts),
      clv: mid === null || mid === undefined ? null : mid - o.price,
      void: false,
      resolvedBy: res.resolvedBy ?? "live",
    };
    entries[key] = { ...entry, closed: true };
    events.push(closed);
  }
  return { state: { entries }, events };
}

/** Void entries still open `maxAgeMs` after they opened: zero payout and PnL, excluded from hit rate. */
export function voidStale(state: PaperState, nowMs: number, maxAgeMs: number = VOID_AFTER_MS): PaperResult {
  const entries = { ...state.entries };
  const events: LedgerEvent[] = [];
  for (const [key, entry] of Object.entries(state.entries)) {
    const o = entry.opened;
    if (entry.closed || nowMs - Date.parse(o.ts) < maxAgeMs) continue;
    entries[key] = { ...entry, closed: true };
    events.push({
      v: 1,
      type: "entry-closed",
      ts: new Date(nowMs).toISOString(),
      source: "world",
      ideaId: o.ideaId,
      marketTicker: o.marketTicker,
      outcome: o.outcome,
      payout: 0,
      pnl: 0,
      clv: null,
      void: true,
      resolvedBy: "void-timeout",
    });
  }
  return { state: { entries }, events };
}
