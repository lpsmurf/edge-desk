"use client";
import type { DataMode, Idea, Input } from "@edge-desk/core";
import { useEffect, useRef } from "react";
import useSWR from "swr";
import {
  type CrossVenueResponse,
  crossVenueVerdict,
  parseUpDownTicker,
  pmAskFor,
} from "@/lib/cross-venue-route";
import { edgeClass, fmt, fmtCash, fmtSigned, inputAge, REASON_LABEL, SOURCE_NAME } from "@/lib/format";
import { hedgePlanForIdea } from "@/lib/hedge-from-idea";
import CountUp from "@/vendor/react-bits/CountUp";
import { useCalibration } from "./ledger-tab";

const find = (idea: Idea, re: RegExp): Input | undefined => idea.inputs.find((i) => re.test(i.label));
const usd = (x: number) => `$${x.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

function Explanation({ idea }: { idea: Idea }) {
  const mark = find(idea, /^Phoenix .* mark/);
  const open = find(idea, /^World open price/);
  const vol = find(idea, /^Realized vol/);
  const tau = find(idea, /^Seconds to close/);
  if (!mark || !open || !vol || !tau) {
    return (
      <p className="text-dim">
        No fair value for this outcome: the model inputs (Phoenix price, World open price, volatility, time
        left) are not all available. Reason: {REASON_LABEL[idea.reason]}.
      </p>
    );
  }
  const asset = mark.label.split(" ")[1] ?? "the asset";
  const minutes = tau.value / 60;
  const side = ["down", "no"].includes(idea.outcome.toLowerCase()) ? "below" : "at or above";
  return (
    <div className="space-y-2 text-dim">
      <p>
        <span className="text-ink">
          Fair value is the probability that {asset} closes this window {side} {usd(open.value)}
        </span>
        , given the current Phoenix price {usd(mark.value)}, {minutes.toFixed(1)} minutes left and volatility
        σ = {(vol.value * 100).toFixed(0)}% a year.
      </p>
      <p>
        We assume log-normal price moves over the time left, centred on the recent average price (a TWAP)
        because World settles on an average, not a single tick. Up and Down are complements: their fair values
        sum to 1.
      </p>
      <p>
        Net edge = fair value − ask − fees. A positive number means we think the ask is cheaper than the
        outcome&apos;s true chance, after costs.
      </p>
    </div>
  );
}

function Calibration({ p }: { p: number | null }) {
  const { data } = useCalibration();
  if (!data) return <p className="text-dim">Loading…</p>;
  if (!data.available) return <p className="text-dim">Not available yet. {data.reason}</p>;
  const b = p === null ? undefined : data.buckets.find((x) => p >= x.lo && p < x.hi);
  if (!b) return <p className="text-dim">No bucket covers this probability.</p>;
  return (
    <p>
      Past predictions near {b.lo.toFixed(2)}–{b.hi.toFixed(2)}: predicted {b.predicted.toFixed(3)}, realized{" "}
      {b.realized.toFixed(3)} over {b.count} windows. Backtest, not live results.
    </p>
  );
}

function CrossVenue({ idea }: { idea: Idea }) {
  const { data, error } = useSWR<CrossVenueResponse>(
    parseUpDownTicker(idea.marketTicker)
      ? `/api/cross-venue?ticker=${encodeURIComponent(idea.marketTicker)}`
      : null,
    (url: string) => fetch(url).then((r) => r.json() as Promise<CrossVenueResponse>),
    { revalidateOnFocus: false, refreshInterval: 15_000 },
  );
  if (!parseUpDownTicker(idea.marketTicker))
    return <p className="text-dim">Not a crypto Up/Down market; no Polymarket equivalent.</p>;
  if (error) return <p className="text-dim">Could not reach the Polymarket check.</p>;
  if (!data) return <p className="text-dim">Reading Polymarket…</p>;
  if (!data.available) return <p className="text-dim">{data.reason}</p>;
  const pm = pmAskFor(idea.outcome, data.upBid, data.upAsk);
  const v = crossVenueVerdict(idea.price, pm);
  return (
    <div className="space-y-1.5 text-dim">
      <p>
        Same window on Polymarket ({idea.outcome}): ask <span className="num text-ink">{fmt(pm)}</span> vs
        World ask <span className="num text-ink">{fmt(idea.price)}</span>.{" "}
        {v && <span className={Math.abs(v.gapCents) <= 2 ? "text-ink" : "text-warn"}>{v.text}</span>}
      </p>
      <p className="text-xs">
        Context: on 2,494 settled markets World&apos;s prices were more accurate than Polymarket&apos;s, and
        copying Polymarket when they differed lost money. A gap is a reason to look, not a trade.
      </p>
      <p className="text-xs">
        {data.source}, {data.fetchedAt.slice(11, 19)} UTC. Display only.
      </p>
    </div>
  );
}

const H = ({ children }: { children: string }) => (
  <h3 className="mb-1.5 mt-5 text-xs font-medium uppercase tracking-wide text-dim">{children}</h3>
);

export function IdeaDrawer({
  idea,
  dataMode,
  now,
  onClose,
  onHedge,
}: {
  idea: Idea;
  dataMode: DataMode;
  now: number;
  onClose: () => void;
  /** Open the Phoenix hedge ticket for this idea. */
  onHedge: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      prev?.focus?.();
    };
  }, [onClose]);

  const f = idea.fees;
  const rows: [string, number][] = [
    ["World protocol fee", f.worldProtocol],
    ["World platform fee", f.worldPlatform],
    ["Expected slippage", f.slippage],
  ];
  const keyOf = (label: string) =>
    label.startsWith("World protocol")
      ? "worldProtocol"
      : label.startsWith("World platform")
        ? "worldPlatform"
        : "slippage";

  return (
    <>
      <button
        type="button"
        aria-label="Close idea card"
        onClick={onClose}
        className="fixed inset-0 z-10 cursor-default bg-black/40"
      />
      <aside
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-label={`Idea ${idea.marketTicker} ${idea.outcome}`}
        className="fixed inset-y-0 right-0 z-20 w-full max-w-md overflow-y-auto border-l border-line bg-panel p-5 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold">
              {idea.marketTicker} · {idea.outcome}
            </h2>
            <p className="text-xs text-dim">
              Ask {fmt(idea.price)} · Fair {fmt(idea.fairProbability)} · {REASON_LABEL[idea.reason]}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-line px-2 py-0.5 text-xs text-dim hover:text-ink"
          >
            Close
          </button>
        </div>

        <p className="mt-4 text-xs text-dim">Net edge, after all fees</p>
        <p className={`num text-left text-4xl font-semibold ${edgeClass(idea.netEdge)}`}>
          {idea.netEdge === null ? (
            "–"
          ) : (
            <CountUp
              key={idea.id}
              to={idea.netEdge}
              decimals={3}
              duration={0.6}
              trigger="load"
              prefix={idea.netEdge > 0 ? "+" : ""}
            />
          )}
        </p>
        <p className="num text-left text-xs text-dim">
          gross {fmtSigned(idea.grossEdge)} − fees {fmt(f.total)}
        </p>

        <H>Model inputs</H>
        <table className="w-full text-xs">
          <thead>
            <tr className="text-dim">
              <th scope="col" className="py-1 text-left font-normal">
                Input
              </th>
              <th scope="col" className="py-1 text-right font-normal">
                Value
              </th>
              <th scope="col" className="py-1 text-left font-normal pl-3">
                Source
              </th>
              <th scope="col" className="py-1 text-right font-normal">
                Age
              </th>
            </tr>
          </thead>
          <tbody>
            {idea.inputs.map((i) => (
              <tr key={i.label} className="border-t border-line/60 align-top">
                <td className="py-1 pr-2">{i.label}</td>
                <td className="num py-1">{i.value.toLocaleString("en-US", { maximumFractionDigits: 4 })}</td>
                <td className="py-1 pl-3">{SOURCE_NAME[i.source]}</td>
                <td className="num py-1">{inputAge(i, now)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <H>How the fair value is computed</H>
        <Explanation idea={idea} />

        <H>Fees per contract</H>
        <table className="w-full text-xs">
          <tbody>
            {rows.map(([label, v]) => {
              const unverified = f.unverified.includes(keyOf(label));
              return (
                <tr key={label} className="border-t border-line/60">
                  <th scope="row" className="py-1 text-left font-normal">
                    {label}
                    {unverified && (
                      <span className="ml-2 rounded border border-warn/60 px-1 text-warn">
                        ⚠ unverified, 0 used
                      </span>
                    )}
                  </th>
                  <td className="num py-1">{fmt(v)}</td>
                </tr>
              );
            })}
            <tr className="border-t border-line">
              <th scope="row" className="py-1 text-left font-medium">
                Total
              </th>
              <td className="num py-1 font-medium">{fmt(f.total)}</td>
            </tr>
          </tbody>
        </table>

        <H>Cross-venue check</H>
        <CrossVenue idea={idea} />

        <H>Calibration evidence</H>
        <div className="text-dim">
          <Calibration p={idea.fairProbability} />
        </div>

        <H>Sizing</H>
        <p className="text-dim">
          Suggested stake {fmtCash(idea.suggestedStakeCash)} ({(idea.kellyFraction * 100).toFixed(1)}% of
          bankroll).
        </p>

        <div className="mt-6">
          {(() => {
            const plan = dataMode === "fixture" ? null : hedgePlanForIdea(idea, now);
            const why =
              dataMode === "fixture"
                ? "Fixture World data: this idea can never be traded or hedged."
                : plan && !plan.ok
                  ? plan.reason
                  : null;
            return (
              <>
                <button
                  type="button"
                  disabled={why !== null}
                  onClick={onHedge}
                  className="w-full rounded border border-accent px-3 py-2 text-ink hover:bg-accent/10 disabled:cursor-not-allowed disabled:border-line disabled:text-dim disabled:opacity-60"
                >
                  Hedge on Phoenix
                </button>
                {why ? (
                  <p className="mt-2 text-xs text-warn">{why}</p>
                ) : (
                  plan?.ok && (
                    <p className="mt-2 text-xs text-dim">
                      {plan.hedge.side} {plan.hedge.baseUnits} {plan.request.symbol} ≈ $
                      {plan.hedge.notionalUsd.toFixed(2)}
                      {plan.hedge.notionalToStake !== null &&
                        ` · ${plan.hedge.notionalToStake.toFixed(1)}× the stake`}
                      {plan.hedge.unstable && " · ⚠ unstable near expiry"}
                    </p>
                  )
                )}
              </>
            );
          })()}
        </div>
      </aside>
    </>
  );
}
