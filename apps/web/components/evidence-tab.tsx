"use client";
import type { ReactNode } from "react";
import useSWR from "swr";
import type { CryptoVsPolymarketResponse } from "@/lib/crypto-vs-polymarket-route";
import type {
  MmSimRunSummary,
  WorldCalibrationResponse,
  WorldMmSimResponse,
} from "@/lib/world-evidence-route";

// 404 carries a JSON body with the reproducing command, so parse it for any status.
const fetcher = <T,>(url: string): Promise<T> => fetch(url).then((r) => r.json() as Promise<T>);
const opts = { revalidateOnFocus: false, revalidateIfStale: false };

const f = (n: number | null, d = 3) => (n === null ? "–" : n.toFixed(d));
const cents = (n: number | null) => (n === null ? "–" : `${Math.round(n * 100)}¢`);
const usd = (n: number) => `${n < 0 ? "−" : "+"}$${Math.abs(n).toFixed(2)}`;
/** "2026-12-03T18:46:18Z" -> "2026-12-03 18:46 UTC"; deterministic, no locale. */
const utc = (iso: string | null) =>
  iso === null ? "unknown" : iso.length <= 10 ? iso : `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
/** Recording window; the end drops its date when it is the same day. */
const utcRange = (from: string | null, to: string | null) =>
  from && to && from.slice(0, 10) === to.slice(0, 10)
    ? `${utc(from).slice(0, 16)}–${utc(to).slice(11)}`
    : `${utc(from)} to ${utc(to)}`;

const TH = "px-2 py-1.5 font-normal";
const TD = "num px-2 py-1.5";

/** Fixed-height placeholder for loading and error states, so the panel never jumps. */
function Placeholder({ height, children }: { height: string; children: ReactNode }) {
  return (
    <div className={`${height} rounded border border-line bg-panel p-4 text-dim`} aria-live="polite">
      {children}
    </div>
  );
}

function Unavailable({ what, reason, command }: { what: string; reason: string; command: string }) {
  return (
    <>
      {what} not available. {reason} Reproduce with: <code className="text-ink">{command}</code>
    </>
  );
}

function CalibrationPanel() {
  const { data, error } = useSWR<WorldCalibrationResponse>("/api/world-calibration", fetcher, opts);
  const height = "min-h-[40rem]";
  if (error)
    return (
      <Placeholder height={height}>
        Could not load World calibration: {String(error.message ?? error)}
      </Placeholder>
    );
  if (!data) return <Placeholder height={height}>Scoring recorded World quotes…</Placeholder>;
  if (!data.available) {
    return (
      <Placeholder height={height}>
        <Unavailable what="World calibration" {...data} />
      </Placeholder>
    );
  }
  const showBuckets = data.markets >= data.minMarkets;
  return (
    <section aria-labelledby="ev-cal" className={`${height} space-y-2 rounded border border-line p-3`}>
      <h2 id="ev-cal" className="text-sm font-semibold">
        Is World calibrated? <span className="font-normal text-dim">(backtest on recorded World quotes)</span>
      </h2>
      <p>
        Brier score, model <span className="num">{f(data.all.brierModel, 4)}</span> vs World mid{" "}
        <span className="num">{f(data.all.brierWorld, 4)}</span>{" "}
        <span className="text-xs text-dim">
          (lower is better; always 0.5 scores 0.25; {data.rowsScored} five-minute rows)
        </span>
      </p>
      <p className="text-warn">{data.reading}</p>
      {showBuckets ? (
        <div className="overflow-x-auto">
          <table className="w-full max-w-3xl border-collapse">
            <caption className="pb-2 text-left text-xs text-dim">
              Reliability vs World, all rows: how often YES happened when each side predicted a bucket.
            </caption>
            <thead>
              <tr className="text-xs text-dim">
                <td />
                <th scope="colgroup" colSpan={3} className={`${TH} text-center`}>
                  Model
                </th>
                <th scope="colgroup" colSpan={3} className={`${TH} text-center`}>
                  World mid
                </th>
              </tr>
              <tr className="border-b border-line text-xs text-dim">
                <th scope="col" className={`${TH} text-left`}>
                  Bucket
                </th>
                {(["model", "world"] as const).flatMap((side) =>
                  ["Predicted", "Hit rate", "Count"].map((h) => (
                    <th key={`${side}-${h}`} scope="col" className={`${TH} text-right`}>
                      {h}
                    </th>
                  )),
                )}
              </tr>
            </thead>
            <tbody>
              {data.all.bucketsModel.map((m, i) => {
                const w = data.all.bucketsWorld[i];
                return (
                  <tr key={m.lo} className="border-b border-line/60">
                    <th scope="row" className="px-2 py-1.5 text-left font-normal">
                      {m.lo.toFixed(1)}–{m.hi.toFixed(1)}
                    </th>
                    <td className={TD}>{f(m.meanP)}</td>
                    <td className={TD}>{f(m.realizedRate, 2)}</td>
                    <td className={`${TD} text-dim`}>{m.count}</td>
                    <td className={TD}>{f(w?.meanP ?? null)}</td>
                    <td className={TD}>{f(w?.realizedRate ?? null, 2)}</td>
                    <td className={`${TD} text-dim`}>{w?.count ?? 0}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-dim">
          Small sample ({data.markets} markets, under {data.minMarkets}), no claim; bucket table hidden.
        </p>
      )}
      <p className="text-xs text-dim">
        Phoenix − Chainlink basis mean <span className="num">${data.basis.mean.toFixed(0)}</span> (sd{" "}
        <span className="num">${data.basis.sd.toFixed(0)}</span>, {data.basis.n} markets), applied per market
        at the open minute; without it the model scores{" "}
        <span className="num">{f(data.brierModelNoBasis, 4)}</span>. Rows with spread ≤ 20¢ only (
        {data.nonWide.rows} rows): model <span className="num">{f(data.nonWide.brierModel, 4)}</span> vs World{" "}
        <span className="num">{f(data.nonWide.brierWorld, 4)}</span>.
      </p>
      <p className="text-xs text-dim">
        Source: {data.label}. Quotes {utc(data.dataFrom)} to {utc(data.dataTo)}, recorded from World MCP{" "}
        {utcRange(data.recordedFrom, data.recordedTo)}; Phoenix 1m candles fetched{" "}
        {utc(data.phoenix.fetchedAt)}. Files: {data.source}.
      </p>
    </section>
  );
}

const ruleName = (r: MmSimRunSummary) =>
  r.captureShare === null
    ? "cross"
    : `volume ${Math.round(r.captureShare * 100)}%${r.captureShare >= 1 ? " (upper bound)" : ""}`;

function MmSimPanel() {
  const { data, error } = useSWR<WorldMmSimResponse>("/api/world-mm-sim", fetcher, opts);
  const height = "min-h-[26rem]";
  if (error)
    return (
      <Placeholder height={height}>
        Could not load the simulation: {String(error.message ?? error)}
      </Placeholder>
    );
  if (!data) return <Placeholder height={height}>Replaying recorded World books…</Placeholder>;
  if (!data.available) {
    return (
      <Placeholder height={height}>
        <Unavailable what="Spread simulation" {...data} />
      </Placeholder>
    );
  }
  const ks = [...new Set(data.runs.map((r) => r.k))];
  const byK = ks.map((k) => {
    const runs = data.runs.filter((r) => r.k === k);
    return {
      k,
      cross: runs.find((r) => r.captureShare === null),
      upper: runs.find((r) => r.captureShare === 1),
    };
  });
  const base = byK.find((x) => x.k === data.quoteParams.k)?.cross;
  return (
    <section aria-labelledby="ev-mm" className={`${height} space-y-2 rounded border border-line p-3`}>
      <h2 id="ev-mm" className="text-sm font-semibold">
        Edge Desk vs World spread <span className="font-normal text-dim">(simulation)</span>
      </h2>
      <p className="rounded border border-warn/50 bg-warn/10 px-3 py-1.5 text-warn">
        Simulation on recorded World data — not a forecast; World has no public maker access; fills from
        5-minute top of book.
      </p>
      {base && (
        <p>
          At k <span className="num">{f(base.k, 1)}</span>: Edge Desk quotes{" "}
          <span className="num text-accent">{cents(base.totals.avgSpreadOurs)}</span> wide vs World{" "}
          <span className="num">{cents(base.totals.avgSpreadWorld)}</span>{" "}
          <span className="text-xs text-dim">(average YES ask − bid over the same rows)</span>
        </p>
      )}
      <div className="overflow-x-auto">
        <table className="w-full max-w-4xl border-collapse">
          <caption className="pb-2 text-left text-xs text-dim">
            Per spread setting k. PnL is a range: the cross rule is the conservative low end, 100% volume
            capture the upper bound. Cross PnL splits into spread capture and inventory/settlement.
          </caption>
          <thead>
            <tr className="border-b border-line text-xs text-dim">
              {[
                "k",
                "Our spread",
                "World spread",
                "PnL low (cross)",
                "of which spread",
                "of which inventory",
                "Cross fills",
                "PnL high (100% vol)",
              ].map((h, i) => (
                <th key={h} scope="col" className={`${TH} ${i === 0 ? "text-left" : "text-right"}`}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {byK.map(({ k, cross, upper }) => (
              <tr key={k} className="border-b border-line/60">
                <th scope="row" className="num px-2 py-1.5 text-left font-normal">
                  {f(k, 1)}
                </th>
                <td className={TD}>{f(cross?.totals.avgSpreadOurs ?? null)}</td>
                <td className={TD}>{f(cross?.totals.avgSpreadWorld ?? null)}</td>
                <td className={`${TD} ${cross && cross.totals.pnlUsd < 0 ? "text-loss" : ""}`}>
                  {cross ? usd(cross.totals.pnlUsd) : "–"}
                </td>
                <td className={TD}>{cross ? usd(cross.totals.spreadCaptureUsd) : "–"}</td>
                <td className={`${TD} ${cross && cross.totals.inventoryPnlUsd < 0 ? "text-loss" : ""}`}>
                  {cross ? usd(cross.totals.inventoryPnlUsd) : "–"}
                </td>
                <td className={`${TD} text-dim`}>{cross?.totals.fills ?? "–"}</td>
                <td className={`${TD} ${upper && upper.totals.pnlUsd < 0 ? "text-loss" : ""}`}>
                  {upper ? usd(upper.totals.pnlUsd) : "–"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details className="text-xs text-dim">
        <summary className="cursor-pointer hover:text-ink">
          Fill rules and all {data.runs.length} runs
        </summary>
        <dl className="mt-2 space-y-1">
          {(["cross", "volume"] as const).map((rule) => (
            <div key={rule}>
              <dt className="text-ink">
                {rule === "cross" ? "Cross (conservative)" : "Volume share (assumption)"}
              </dt>
              <dd>{data.fillRuleNotes[rule]}</dd>
            </div>
          ))}
        </dl>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full border-collapse">
            <caption className="pb-1 text-left">
              Totals over {data.runs[0]?.totals.markets ?? 0} markets.
            </caption>
            <thead>
              <tr className="border-b border-line">
                {["k", "Rule", "PnL", "Fills", "Contracts", "Markout", "Peak loss", "Resting", "Skipped"].map(
                  (h, i) => (
                    <th key={h} scope="col" className={`${TH} ${i < 2 ? "text-left" : "text-right"}`}>
                      {h}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {data.runs.map((r) => (
                <tr key={`${r.k}-${r.captureShare}`} className="border-b border-line/60">
                  <td className="num px-2 py-1 text-left">{f(r.k, 1)}</td>
                  <th scope="row" className="px-2 py-1 text-left font-normal">
                    {ruleName(r)}
                  </th>
                  <td className="num px-2 py-1">{usd(r.totals.pnlUsd)}</td>
                  <td className="num px-2 py-1">{r.totals.fills}</td>
                  <td className="num px-2 py-1">{r.totals.contracts}</td>
                  <td className="num px-2 py-1">{usd(r.totals.markoutUsd)}</td>
                  <td className="num px-2 py-1">${r.totals.peakSettlementLossUsd.toFixed(2)}</td>
                  <td className="num px-2 py-1">${r.totals.restingCollateralUsd.toFixed(2)}</td>
                  <td className="num px-2 py-1">{r.totals.skippedInWindow + r.totals.skippedGap}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="mt-2 list-disc space-y-0.5 pl-5">
          {data.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </details>
      <p className="text-xs text-dim">
        Source: {data.label}. Rows {utc(data.dataFrom)} to {utc(data.dataTo)}, recorded from World MCP{" "}
        {utcRange(data.recordedFrom, data.recordedTo)}; Phoenix 1m candles fetched{" "}
        {utc(data.phoenix.fetchedAt)}; basis {data.basisMethod}. Files: {data.source}.
      </p>
    </section>
  );
}

const signedCents = (n: number | null) =>
  n === null ? "–" : `${n < 0 ? "−" : "+"}${Math.abs(n * 100).toFixed(1)}¢`;

function CrossVenuePanel() {
  const { data, error } = useSWR<CryptoVsPolymarketResponse>("/api/crypto-vs-polymarket", fetcher, opts);
  const height = "min-h-[24rem]";
  if (error)
    return (
      <Placeholder height={height}>
        Could not load the comparison: {String(error.message ?? error)}
      </Placeholder>
    );
  if (!data) return <Placeholder height={height}>Loading World vs Polymarket…</Placeholder>;
  if (!data.available)
    return (
      <Placeholder height={height}>
        <Unavailable what="World vs Polymarket" {...data} />
      </Placeholder>
    );
  const label = (i: string) => (i === "1h" ? "Hourly" : i === "15m" ? "15-minute" : i);
  return (
    <section aria-labelledby="ev-pm" className={`${height} space-y-2 rounded border border-line p-3`}>
      <h2 id="ev-pm" className="text-sm font-semibold">
        Is World more accurate than Polymarket?{" "}
        <span className="font-normal text-dim">(same crypto Up/Down windows, settled)</span>
      </h2>
      <p>
        On <span className="num">{data.totalMarkets.toLocaleString("en-US")}</span> identical markets,
        World&apos;s prices were more accurate on{" "}
        <span className="num text-accent">{data.worldBetterOn}</span> of{" "}
        <span className="num">{data.comparisons}</span> coin-and-window comparisons. Copying Polymarket&apos;s
        price onto World lost money.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full max-w-4xl border-collapse">
          <caption className="pb-2 text-left text-xs text-dim">
            Brier score of each venue&apos;s price against World&apos;s settlement (lower is better). Follow =
            buy on World when Polymarket is at least 5¢ more confident, one $1 contract per market.
          </caption>
          <thead>
            <tr className="border-b border-line text-xs text-dim">
              {[
                "Window",
                "Coin",
                "Markets",
                "World",
                "Polymarket",
                "Settled differently",
                "Follow, per $1",
              ].map((h, i) => (
                <th key={h} scope="col" className={`${TH} ${i < 2 ? "text-left" : "text-right"}`}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.reports.flatMap((r) =>
              [["All", r.overall] as const, ...Object.entries(r.byAsset)].map(([coin, s]) => {
                const follow = s.follow.find((e) => e.threshold === 0.05);
                const better =
                  s.brierWorld !== null && s.brierPolymarket !== null && s.brierWorld < s.brierPolymarket;
                const all = coin === "All";
                return (
                  <tr
                    key={`${r.interval}-${coin}`}
                    className={`border-b border-line/60 ${all ? "font-medium" : ""}`}
                  >
                    <th scope="row" className="px-2 py-1.5 text-left font-normal">
                      {all ? `${label(r.interval)}, ${r.days} days` : ""}
                    </th>
                    <td className="px-2 py-1.5">{coin.toUpperCase()}</td>
                    <td className={`${TD} text-dim`}>{s.markets.toLocaleString("en-US")}</td>
                    <td className={`${TD} ${better ? "text-accent" : ""}`}>{f(s.brierWorld, 4)}</td>
                    <td className={TD}>{f(s.brierPolymarket, 4)}</td>
                    <td className={TD}>{s.settlementMismatches}</td>
                    <td
                      className={`${TD} ${follow?.meanPnl != null && follow.meanPnl < 0 ? "text-loss" : ""}`}
                    >
                      {signedCents(follow?.meanPnl ?? null)}
                      <span className="text-dim"> ({follow?.trades ?? 0})</span>
                    </td>
                  </tr>
                );
              }),
            )}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-dim">
        The hourly gap is small and untested for significance; the 15-minute gap is larger. Polymarket&apos;s
        public history is per minute, so its price can be up to 60 s older than World&apos;s row, which costs
        it a little. Polymarket prices are read live and never stored; only these summaries are committed.
        Generated {data.reports.map((r) => utc(r.generatedAt)).join(" and ")}.
      </p>
    </section>
  );
}

/** Spec 015 T004 + spec 017 T004: recorded-data evidence for World. Read-only; nothing here trades. */
export function EvidenceTab() {
  return (
    <div className="space-y-3">
      <CrossVenuePanel />
      <CalibrationPanel />
      <MmSimPanel />
    </div>
  );
}
