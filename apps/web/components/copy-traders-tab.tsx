"use client";
import type { LeaderboardRow } from "@edge-desk/recorder";
import useSWR from "swr";
import type { LeaderboardResponse } from "@/lib/leaderboard-route";

// 404 carries a JSON body with the command to generate the file, so parse it for any status.
const fetcher = (url: string): Promise<LeaderboardResponse> => fetch(url).then((r) => r.json());

const short = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);
const pct = (n: number | null) => (n === null ? "–" : `${(n * 100).toFixed(0)}%`);
const bps = (r: LeaderboardRow) => (r.takerFeeRate === null ? "default" : (r.takerFeeRate * 1e4).toFixed(1));
const usd = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toFixed(2)}`;

const HEAD = ["Trader", "Trips", "Net $", "Percentile", "Verdict", "Maker %", "Fee bps"];

function Table({
  rows,
  caption,
  verdictOverride,
}: {
  rows: LeaderboardRow[];
  caption: string;
  verdictOverride?: string;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse">
        <caption className="pb-2 text-left text-xs text-dim">{caption}</caption>
        <thead>
          <tr className="border-b border-line text-xs text-dim">
            {HEAD.map((h, i) => (
              <th
                key={h}
                scope="col"
                className={`px-2 py-1.5 font-normal ${i === 0 || i === 4 ? "text-left" : "text-right"}`}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.authority} className="border-b border-line/60 hover:bg-panel">
              <td className="px-2 py-1.5">
                <a
                  href={`https://solscan.io/account/${r.authority}`}
                  target="_blank"
                  rel="noreferrer noopener"
                  title={r.authority}
                  className="underline decoration-line underline-offset-2 hover:decoration-accent"
                >
                  {short(r.authority)}
                </a>
              </td>
              <td className="num px-2 py-1.5">{r.trips}</td>
              <td className={`num px-2 py-1.5 ${r.netPnlUsd < 0 ? "text-loss" : ""}`}>{usd(r.netPnlUsd)}</td>
              <td className="num px-2 py-1.5">{r.percentile === null ? "–" : r.percentile.toFixed(2)}</td>
              <td className="px-2 py-1.5">
                {r.verdict === "error"
                  ? `error: ${r.error?.slice(0, 40) ?? "unknown"}`
                  : (verdictOverride ?? r.verdict)}
              </td>
              <td className="num px-2 py-1.5">{pct(r.makerShare)}</td>
              <td className="num px-2 py-1.5">{bps(r)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CopyTradersTab({ onPreview }: { onPreview: () => void }) {
  const { data, error } = useSWR("/api/leaderboard", fetcher, { revalidateOnFocus: false });
  if (error) return <p className="text-loss">Could not load leaderboard: {String(error.message ?? error)}</p>;
  if (!data) return <p className="text-dim">Loading…</p>;
  if (!data.available) {
    return (
      <div className="space-y-2 rounded border border-line bg-panel p-4 text-dim">
        <p>No leaderboard generated yet. {data.reason}</p>
        <p>
          Generate it (takes several minutes) with: <code className="text-ink">{data.command}</code>
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <div className="space-y-1 text-xs text-dim">
        <p>
          Source: Phoenix public fills, generated {new Date(data.generatedAt).toLocaleString()} (
          {data.period.days} d window, {data.scored} scored of {data.discovered} discovered).
        </p>
        <p>
          Percentiles are versus random-entry controls (direction held fixed); past results do not predict
          future ones.
        </p>
      </div>
      {data.rows.length === 0 ? (
        <p className="text-dim">No traders passed the filters in this run.</p>
      ) : (
        <Table rows={data.rows} caption="Ranked traders, best verdict first" />
      )}
      {data.marketMakers.length > 0 && (
        <Table
          rows={data.marketMakers}
          caption="Excluded: maker-heavy traders (a random-taker control is unfair to them), not ranked"
          verdictOverride="n/a (market maker)"
        />
      )}
      <button
        type="button"
        onClick={onPreview}
        className="rounded border border-line px-2.5 py-1 text-xs hover:text-ink"
      >
        Copy a trade (preview)
      </button>
    </div>
  );
}
