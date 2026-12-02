"use client";
import useSWR from "swr";
import type { CalibrationResponse } from "@/lib/types";

const fetcher = (url: string): Promise<CalibrationResponse> => fetch(url).then((r) => r.json());

export const useCalibration = () => useSWR("/api/calibration", fetcher, { revalidateOnFocus: false });

export function LedgerTab() {
  const { data, error } = useCalibration();
  if (error) return <p className="text-loss">Could not load calibration: {String(error.message ?? error)}</p>;
  if (!data) return <p className="text-dim">Loading…</p>;
  if (!data.available) {
    return (
      <p className="rounded border border-line bg-panel p-4 text-dim">
        Calibration table not available. {data.reason} Backtests are labelled as backtests; no performance
        claim is shown without ledger entries.
      </p>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full max-w-2xl border-collapse">
        <caption className="pb-2 text-left text-xs text-dim">
          Calibration: predicted vs realized, pooled buckets. Source: {data.source}
        </caption>
        <thead>
          <tr className="border-b border-line text-xs text-dim">
            <th scope="col" className="px-2 py-1.5 text-left font-normal">
              Bucket
            </th>
            <th scope="col" className="px-2 py-1.5 text-right font-normal">
              Predicted
            </th>
            <th scope="col" className="px-2 py-1.5 text-right font-normal">
              Realized
            </th>
            <th scope="col" className="px-2 py-1.5 text-right font-normal">
              Count
            </th>
          </tr>
        </thead>
        <tbody>
          {data.buckets.map((b) => (
            <tr key={b.lo} className="border-b border-line/60">
              <td className="px-2 py-1.5">
                {b.lo.toFixed(2)}–{b.hi.toFixed(2)}
              </td>
              <td className="num px-2 py-1.5">{b.predicted.toFixed(3)}</td>
              <td className="num px-2 py-1.5">{b.realized.toFixed(3)}</td>
              <td className="num px-2 py-1.5">{b.count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
