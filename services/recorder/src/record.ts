// Live paper-record loop: scan every few seconds, open paper entries, close them on resolution.
// Run: pnpm --filter @edge-desk/recorder record --protocol-fee <cash/contract> [--ledger <path>]
//        [--interval 5] [--iterations N] [--fixtures] [--series WXBTC60M,...]
// Live mode needs WORLD_API_KEY and a protocol fee confirmed from a live World /order quote
// (--protocol-fee or env WORLD_PROTOCOL_FEE). --fixtures uses hand-built World data: no entries, no basis.
// Read-only toward venues; the only write is the local ledger. Ctrl-C releases the lock.
// Invariant: in-memory state only advances after every event of that step was appended to the ledger.
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  applyResolution,
  applyScan,
  type BasisObservationEvent,
  type LedgerEvent,
  type Market,
  type PaperResult,
  type PaperState,
  paperStateFromEvents,
  parseLedger,
  pruneClosed,
  voidStale,
} from "@edge-desk/core";
import { createPhoenixReader } from "@edge-desk/venue-phoenix";
import { createWorldClient } from "@edge-desk/venue-world";
import { paperLedgerPath } from "./paths.js";
import { runScan, type ScanResult } from "./record-scan.js";
import { SUPPORTED_SERIES } from "./run-scan.js";
import { type LedgerWriter, openLedgerWriter, readLedgerText } from "./store.js";

/** Basis is only meaningful near the open: skip markets that opened longer ago than this. */
const BASIS_WINDOW_MS = 120_000;
/** Do not hit World for resolutions more often than this. */
const RESOLUTION_POLL_MS = 30_000;
/** Per-market caches live this long after the market closed or its entries were resolved/voided. */
const CACHE_KEEP_MS = 60 * 60 * 1000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Mids = Record<string, number | null>;

interface Tracked {
  mids: Mids;
  seenLive: boolean;
  basisDone: boolean;
  /** latest of: market close, last entry close for this market */
  lastActivityMs: number;
}

export interface RecorderDeps {
  writer: Pick<LedgerWriter, "append">;
  /** Events already in the ledger: the single source of truth for state after a restart. */
  existingEvents: LedgerEvent[];
  scan: () => Promise<ScanResult>;
  /** World finalized markets; omit in fixture mode. */
  resolutions?: () => Promise<{ ticker: string; yesWon: boolean | "scalar" }[]>;
  /** Fixture data has no real window opens: never emit basis observations. */
  emitBasis: boolean;
  iterations: number;
  intervalMs: number;
  shouldStop?: () => boolean;
  now?: () => number;
  log?: (line: string) => void;
  warn?: (line: string) => void;
}

function basisEvents(scan: ScanResult, tracked: Map<string, Tracked>): BasisObservationEvent[] {
  const out: BasisObservationEvent[] = [];
  for (const m of scan.world.markets) {
    const t = tracked.get(m.ticker);
    const mark = m.asset ? scan.refs.get(m.asset)?.snapshot.markPrice : undefined;
    if (!t || t.basisDone || mark === undefined || m.openPriceUsd === null) continue;
    const sinceOpen = scan.nowMs - Date.parse(m.openTime);
    if (sinceOpen < 0 || sinceOpen > BASIS_WINDOW_MS) continue;
    t.basisDone = true;
    out.push({
      v: 1,
      type: "basis-observation",
      ts: new Date(scan.nowMs).toISOString(),
      source: "phoenix",
      asset: m.asset as string,
      marketTicker: m.ticker,
      phoenixMark: mark,
      worldOpen: m.openPriceUsd,
      diff: mark - m.openPriceUsd,
    });
  }
  return out;
}

function track(tracked: Map<string, Tracked>, scan: ScanResult, basisSeed: Set<string>): void {
  for (const m of scan.world.markets satisfies Market[]) {
    const t = tracked.get(m.ticker) ?? {
      mids: {},
      seenLive: false,
      basisDone: basisSeed.has(m.ticker),
      lastActivityMs: 0,
    };
    for (const o of m.outcomes) {
      const q = scan.world.quotes.find((x) => x.mint === o.mint);
      if (q && q.bid !== null && q.ask !== null) t.mids[o.name] = (q.bid + q.ask) / 2;
    }
    t.seenLive = true;
    t.lastActivityMs = Math.max(t.lastActivityMs, Date.parse(m.closeTime));
    tracked.set(m.ticker, t);
  }
}

/**
 * The loop. Append first, apply after: if an append throws, the error propagates (state stays at the last
 * fully persisted step) and the caller exits non-zero. Venue fetch errors only skip the iteration.
 */
export async function runRecorder(deps: RecorderDeps): Promise<{ state: PaperState; events: number }> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((l) => console.log(l));
  const warn = deps.warn ?? ((l) => console.error(l));
  let state = pruneClosed(paperStateFromEvents(deps.existingEvents), now());
  const basisSeed = new Set(
    deps.existingEvents.flatMap((e) => (e.type === "basis-observation" ? [e.marketTicker] : [])),
  );
  const tracked = new Map<string, Tracked>();
  let lastResolutionPoll = Number.NEGATIVE_INFINITY;
  let written = 0;

  const commit = async (step: PaperResult | { state: PaperState; events: LedgerEvent[] }) => {
    for (const e of step.events) {
      await deps.writer.append(e);
      written++;
    }
    state = step.state;
  };
  const hasOpen = () => Object.values(state.entries).some((e) => !e.closed);

  for (let i = 1; i <= deps.iterations && !deps.shouldStop?.(); i++) {
    const started = now();
    let scan: ScanResult | undefined;
    let resolved: Awaited<ReturnType<NonNullable<RecorderDeps["resolutions"]>>> | undefined;
    try {
      scan = await deps.scan();
      if (deps.resolutions && hasOpen() && started - lastResolutionPoll >= RESOLUTION_POLL_MS) {
        lastResolutionPoll = started;
        resolved = await deps.resolutions();
      }
    } catch (err) {
      warn(`iteration ${i} fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (scan) {
      track(tracked, scan, basisSeed);
      await commit(applyScan(state, scan.ideas, scan.nowMs));
      if (deps.emitBasis) {
        for (const e of basisEvents(scan, tracked)) await commit({ state, events: [e] });
      }
    }
    for (const r of resolved ?? []) {
      const t = tracked.get(r.ticker);
      const resolvedAt = new Date(now()).toISOString();
      const step = applyResolution(state, {
        marketTicker: r.ticker,
        yesWon: r.yesWon,
        resolvedAt,
        lastMidBeforeClose: t?.mids ?? {},
        resolvedBy: t?.seenLive ? "live" : "backfill",
      });
      await commit(step);
      if (t && step.events.length > 0) t.lastActivityMs = Math.max(t.lastActivityMs, now());
    }
    const stale = voidStale(state, now());
    await commit(stale);
    for (const e of stale.events) {
      const t = e.type === "entry-closed" ? tracked.get(e.marketTicker) : undefined;
      if (t) t.lastActivityMs = Math.max(t.lastActivityMs, now());
    }

    // Bound memory: closed entries leave state after an hour, and so do per-market caches (never while open).
    state = pruneClosed(state, now());
    const openTickers = new Set(
      Object.values(state.entries).flatMap((e) => (e.closed ? [] : [e.opened.marketTicker])),
    );
    for (const [ticker, t] of tracked) {
      if (!openTickers.has(ticker) && now() - t.lastActivityMs >= CACHE_KEEP_MS) tracked.delete(ticker);
    }

    if (scan) {
      log(
        `[${new Date(now()).toISOString()}] iter ${i}: ${scan.dataMode} data, ${new Set(scan.ideas.map((x) => x.marketTicker)).size} markets, ` +
          `${scan.ideas.filter((x) => x.actionable).length} actionable ideas | open ${openTickers.size} markets, ` +
          `${written} events written this run`,
      );
    }
    if (i < deps.iterations && !deps.shouldStop?.()) {
      await sleep(Math.max(0, deps.intervalMs - (now() - started)));
    }
  }
  return { state, events: written };
}

/** Validated fee in cash per contract, or an error message. */
export function parseProtocolFee(raw: string | undefined): number | string {
  if (raw === undefined || raw.trim() === "") {
    return (
      "live recording needs a verified World protocol fee: pass --protocol-fee <cash per contract> " +
      "(or set WORLD_PROTOCOL_FEE), confirmed from a live World /order quote. " +
      "Without it every idea is flagged unverified-fees and no paper entry would open."
    );
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return `--protocol-fee must be a non-negative number, got "${raw}"`;
  return n;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      ledger: { type: "string", default: paperLedgerPath() },
      interval: { type: "string", default: "5" },
      iterations: { type: "string" },
      fixtures: { type: "boolean", default: false },
      series: { type: "string" },
      "protocol-fee": { type: "string" },
    },
  });
  const intervalMs = Number(values.interval) * 1000;
  const maxIterations =
    values.iterations === undefined ? Number.POSITIVE_INFINITY : Number(values.iterations);
  if (!(intervalMs >= 0)) throw new Error("--interval must be a non-negative number of seconds");
  if (!(maxIterations > 0)) throw new Error("--iterations must be a positive integer");
  const series = values.series
    ? values.series
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : SUPPORTED_SERIES;
  const ledgerPath = values.ledger as string;

  let protocolFee: number | undefined;
  if (!values.fixtures) {
    const fee = parseProtocolFee(values["protocol-fee"] ?? process.env.WORLD_PROTOCOL_FEE);
    if (typeof fee === "string") throw new Error(fee);
    protocolFee = fee;
  }

  const writer = await openLedgerWriter(ledgerPath);
  let stop = false;
  const onSigint = () => {
    stop = true;
    console.error("SIGINT: finishing the current iteration, then releasing the lock");
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigint);
  try {
    const existing = parseLedger(await readLedgerText(ledgerPath));
    if (existing.skipped.length > 0) {
      console.error(`warn: ${existing.skipped.length} unreadable ledger lines skipped`);
    }
    const world = values.fixtures ? undefined : createWorldClient();
    const phoenix = createPhoenixReader();
    await runRecorder({
      writer,
      existingEvents: existing.events,
      scan: () =>
        runScan(
          {
            fixtures: values.fixtures,
            series,
            ...(protocolFee === undefined ? {} : { protocolFeePerContract: protocolFee }),
          },
          { world: world ?? createWorldClient(), phoenix },
        ),
      ...(world
        ? { resolutions: async () => (await Promise.all(series.map((s) => world.listResolutions(s)))).flat() }
        : {}),
      emitBasis: !values.fixtures,
      iterations: maxIterations,
      intervalMs,
      shouldStop: () => stop,
    });
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigint);
    await writer.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`record stopped: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
