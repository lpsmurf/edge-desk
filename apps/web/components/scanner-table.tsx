"use client";
import { FRESHNESS_LIMITS_MS, type Idea } from "@edge-desk/core";
import { ageOf, edgeClass, fmt, fmtAge, fmtCash, fmtSigned, marketLabel, REASON_LABEL } from "@/lib/format";

interface Props {
  ideas: Idea[];
  now: number;
  selected: string | null;
  onSelect: (id: string) => void;
}

const COLS = [
  "Market",
  "Outcome",
  "Ask",
  "Fair",
  "Net edge",
  "Gross",
  "Fees",
  "Stake",
  "Reason",
  "Phx age",
  "World age",
  "",
];
const NUM_COLS = new Set([2, 3, 4, 5, 6, 7, 9, 10]);

function Fees({ idea }: { idea: Idea }) {
  const unverified = idea.fees.unverified;
  return (
    <>
      {fmt(idea.fees.total)}
      {unverified.length > 0 && (
        <span
          role="img"
          aria-label={`unverified: ${unverified.join(", ")}`}
          title={`Unverified: ${unverified.join(", ")}`}
          className="ml-1 text-warn"
        >
          ⚠
        </span>
      )}
    </>
  );
}

function Reason({ idea }: { idea: Idea }) {
  const ok = idea.reason === "ok";
  return (
    <span
      className={`inline-block rounded-full border px-2 py-0.5 text-xs ${
        ok ? "border-accent/60 text-accent" : "border-line text-dim"
      }`}
    >
      {REASON_LABEL[idea.reason]}
    </span>
  );
}

function Age({ idea, source, now }: { idea: Idea; source: "phoenix" | "world"; now: number }) {
  const sec = ageOf(idea, source, now);
  const late = sec !== null && sec * 1000 > FRESHNESS_LIMITS_MS[source];
  return <span className={late ? "text-warn" : ""}>{fmtAge(sec)}</span>;
}

const TradeButton = () => (
  <button
    type="button"
    disabled
    title="Ticket preparation arrives with the wallet work (spec 005 T005)"
    className="cursor-not-allowed rounded border border-line px-2 py-0.5 text-xs text-dim opacity-60"
  >
    Trade
  </button>
);

export function ScannerTable({ ideas, now, selected, onSelect }: Props) {
  if (ideas.length === 0) return <p className="text-dim">No markets returned by this scan.</p>;
  return (
    <>
      {/* Desktop: dense table */}
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full table-fixed border-collapse">
          <caption className="sr-only">Ideas, highest net edge first</caption>
          <colgroup>
            <col className="w-[16%]" />
            <col className="w-[6%]" />
            <col className="w-[6%]" />
            <col className="w-[6%]" />
            <col className="w-[8%]" />
            <col className="w-[6%]" />
            <col className="w-[7%]" />
            <col className="w-[7%]" />
            <col className="w-[13%]" />
            <col className="w-[7%]" />
            <col className="w-[7%]" />
            <col className="w-[8%]" />
          </colgroup>
          <thead>
            <tr className="border-b border-line text-xs text-dim">
              {COLS.map((c, i) => (
                <th
                  key={c || "action"}
                  scope="col"
                  className={`px-2 py-1.5 font-normal ${NUM_COLS.has(i) ? "text-right" : "text-left"}`}
                >
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ideas.map((i) => (
              <tr
                key={i.id}
                aria-selected={selected === i.id}
                className={`border-b border-line/60 hover:bg-panel ${selected === i.id ? "bg-panel" : ""} ${
                  i.reason === "stale-input" ? "opacity-50" : ""
                }`}
              >
                <td className="truncate px-2 py-1.5">
                  <button
                    type="button"
                    onClick={() => onSelect(i.id)}
                    title={i.marketTicker}
                    className="text-left underline decoration-line underline-offset-2 hover:decoration-accent"
                  >
                    {marketLabel(i.marketTicker)}
                  </button>
                </td>
                <td className="px-2 py-1.5">{i.outcome}</td>
                <td className="num px-2 py-1.5">{fmt(i.price)}</td>
                <td className="num px-2 py-1.5">{fmt(i.fairProbability)}</td>
                <td className={`num px-2 py-1.5 text-base font-semibold ${edgeClass(i.netEdge)}`}>
                  {fmtSigned(i.netEdge)}
                </td>
                <td className="num px-2 py-1.5 text-dim">{fmtSigned(i.grossEdge)}</td>
                <td className="num px-2 py-1.5">
                  <Fees idea={i} />
                </td>
                <td className="num px-2 py-1.5">{fmtCash(i.suggestedStakeCash)}</td>
                <td className="px-2 py-1.5">
                  <Reason idea={i} />
                </td>
                <td className="num px-2 py-1.5">
                  <Age idea={i} source="phoenix" now={now} />
                </td>
                <td className="num px-2 py-1.5">
                  <Age idea={i} source="world" now={now} />
                </td>
                <td className="px-2 py-1.5 text-right">
                  <TradeButton />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Mobile: cards */}
      <ul className="space-y-2 md:hidden">
        {ideas.map((i) => (
          <li
            key={i.id}
            className={`rounded border border-line bg-panel p-3 ${i.reason === "stale-input" ? "opacity-50" : ""}`}
          >
            <div className="flex items-baseline justify-between gap-2">
              <button
                type="button"
                onClick={() => onSelect(i.id)}
                className="truncate text-left font-medium underline decoration-line underline-offset-2"
              >
                <span title={i.marketTicker}>{marketLabel(i.marketTicker)}</span> · {i.outcome}
              </button>
              <span className={`num text-lg font-semibold ${edgeClass(i.netEdge)}`}>
                {fmtSigned(i.netEdge)}
              </span>
            </div>
            <dl className="mt-2 grid grid-cols-3 gap-x-3 gap-y-1 text-xs">
              {[
                ["Ask", fmt(i.price)],
                ["Fair", fmt(i.fairProbability)],
                ["Gross", fmtSigned(i.grossEdge)],
                ["Stake", fmtCash(i.suggestedStakeCash)],
              ].map(([k, v]) => (
                <div key={k}>
                  <dt className="text-dim">{k}</dt>
                  <dd className="num text-left">{v}</dd>
                </div>
              ))}
              <div>
                <dt className="text-dim">Fees</dt>
                <dd className="num text-left">
                  <Fees idea={i} />
                </dd>
              </div>
              <div>
                <dt className="text-dim">Ages</dt>
                <dd className="num text-left">
                  <Age idea={i} source="phoenix" now={now} /> / <Age idea={i} source="world" now={now} />
                </dd>
              </div>
            </dl>
            <div className="mt-2 flex items-center justify-between">
              <Reason idea={i} />
              <TradeButton />
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
