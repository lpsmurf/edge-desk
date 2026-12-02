// Live paper-record loop: scan every few seconds, open paper entries, close them on resolution.
// Run: pnpm --filter @edge-desk/recorder record [--ledger data/ledger.jsonl] [--interval 5]
//        [--iterations N] [--fixtures] [--series WXBTC60M,...]
// Needs WORLD_API_KEY for live mode. --fixtures uses hand-built World data: entries never open by design.
// Read-only toward venues; the only write is the local ledger. Ctrl-C releases the lock.
import { parseArgs } from "node:util";
import {
  applyResolution,
  applyScan,
  type BasisObservationEvent,
  type LedgerEvent,
  type Market,
  type PaperState,
  paperStateFromEvents,
  parseLedger,
  voidStale,
} from "@edge-desk/core";
import { createWorldClient } from "@edge-desk/venue-world";
import { runScan } from "./record-scan.js";
import { SUPPORTED_SERIES } from "./run-scan.js";
import { openLedgerWriter, readLedgerText } from "./store.js";

/** Basis is only meaningful near the open: skip markets that opened longer ago than this. */
const BASIS_WINDOW_MS = 120_000;
/** Do not hit World for resolutions more often than this. */
const RESOLUTION_POLL_MS = 30_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Last World mid per market ticker and outcome name, seen while the market was active. */
type LastMids = Map<string, Record<string, number | null>>;

function updateMids(
  mids: LastMids,
  markets: Market[],
  quotes: { mint: string; bid: number | null; ask: number | null }[],
) {
  for (const m of markets) {
    const row = mids.get(m.ticker) ?? {};
    for (const o of m.outcomes) {
      const q = quotes.find((x) => x.mint === o.mint);
      if (q && q.bid !== null && q.ask !== null) row[o.name] = (q.bid + q.ask) / 2;
    }
    mids.set(m.ticker, row);
  }
}

function basisEvents(
  markets: Market[],
  marks: Map<string, number>,
  done: Set<string>,
  nowMs: number,
): BasisObservationEvent[] {
  const out: BasisObservationEvent[] = [];
  for (const m of markets) {
    const mark = m.asset ? marks.get(m.asset) : undefined;
    if (done.has(m.ticker) || mark === undefined || m.openPriceUsd === null) continue;
    if (nowMs < Date.parse(m.openTime) || nowMs - Date.parse(m.openTime) > BASIS_WINDOW_MS) continue;
    done.add(m.ticker);
    out.push({
      v: 1,
      type: "basis-observation",
      ts: new Date(nowMs).toISOString(),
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

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      ledger: { type: "string", default: "data/ledger.jsonl" },
      interval: { type: "string", default: "5" },
      iterations: { type: "string" },
      fixtures: { type: "boolean", default: false },
      series: { type: "string" },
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
    if (existing.skipped.length > 0)
      console.error(`warn: ${existing.skipped.length} unreadable ledger lines skipped`);
    let state: PaperState = paperStateFromEvents(existing.events);
    const basisDone = new Set(
      existing.events.flatMap((e) => (e.type === "basis-observation" ? [e.marketTicker] : [])),
    );
    const mids: LastMids = new Map();
    const seenLive = new Set<string>();
    const world = values.fixtures ? undefined : createWorldClient();
    let lastResolutionPoll = 0;
    let opened = 0;
    let closed = 0;
    let basis = 0;

    const emit = async (events: LedgerEvent[]) => {
      for (const e of events) await writer.append(e);
      for (const e of events) {
        if (e.type === "entry-opened") opened++;
        else if (e.type === "entry-closed") closed++;
        else if (e.type === "basis-observation") basis++;
      }
    };

    for (let i = 1; i <= maxIterations && !stop; i++) {
      const started = Date.now();
      try {
        const scan = await runScan({ fixtures: values.fixtures, series });
        const marks = new Map([...scan.refs].map(([asset, r]) => [asset, r.snapshot.markPrice]));
        updateMids(mids, scan.world.markets, scan.world.quotes);
        for (const m of scan.world.markets) seenLive.add(m.ticker);

        const afterScan = applyScan(state, scan.ideas, scan.nowMs);
        state = afterScan.state;
        await emit(afterScan.events);
        await emit(basisEvents(scan.world.markets, marks, basisDone, scan.nowMs));

        const hasOpen = Object.values(state.entries).some((e) => !e.closed);
        if (world && hasOpen && started - lastResolutionPoll >= RESOLUTION_POLL_MS) {
          lastResolutionPoll = started;
          for (const s of series) {
            for (const r of await world.listResolutions(s)) {
              const res = applyResolution(state, {
                marketTicker: r.ticker,
                yesWon: r.yesWon,
                resolvedAt: new Date().toISOString(),
                lastMidBeforeClose: mids.get(r.ticker) ?? {},
                resolvedBy: seenLive.has(r.ticker) ? "live" : "backfill",
              });
              state = res.state;
              await emit(res.events);
            }
          }
        }
        const stale = voidStale(state, Date.now());
        state = stale.state;
        await emit(stale.events);

        const openCount = Object.values(state.entries).filter((e) => !e.closed).length;
        console.log(
          `[${new Date().toISOString()}] iter ${i}: ${scan.dataMode} data, ${scan.world.markets.length} markets, ` +
            `${scan.ideas.filter((x) => x.actionable).length} actionable ideas | open ${openCount}, ` +
            `total opened ${opened}, closed ${closed}, basis ${basis} this run`,
        );
      } catch (err) {
        console.error(`iteration ${i} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (i < maxIterations && !stop) await sleep(Math.max(0, intervalMs - (Date.now() - started)));
    }
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigint);
    await writer.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
