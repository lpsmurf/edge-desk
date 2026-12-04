"use client";
import useSWR from "swr";
import type { WorldSnapshotResponse } from "@/lib/world-snapshot-route";

const fetcher = (url: string): Promise<WorldSnapshotResponse> => fetch(url).then((r) => r.json());

const px = (n: number | null | undefined) => (n == null ? "–" : n.toFixed(2));

/** Newest World MCP reading saved by the recorder. Always labelled as recorded, never as a live price. */
export function WorldSnapshotPanel() {
  const { data } = useSWR("/api/world-snapshot", fetcher, { refreshInterval: 30_000 });
  if (!data?.available) return null;
  const rows = [
    { side: "YES", b: data.book.yes },
    { side: "NO", b: data.book.no },
  ];
  return (
    <section aria-label="World MCP snapshot" className="space-y-1 rounded border border-line px-3 py-2">
      <h2 className="text-sm font-semibold">Recorded live from World MCP</h2>
      <p className="text-xs text-dim">
        {data.ticker} · {data.title}
      </p>
      <table className="text-xs">
        <thead>
          <tr className="text-dim">
            <th scope="col" className="pr-4 text-left font-normal">
              Side
            </th>
            <th scope="col" className="pr-4 text-right font-normal">
              Bid
            </th>
            <th scope="col" className="text-right font-normal">
              Ask
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ side, b }) => (
            <tr key={side}>
              <td className="pr-4">{side}</td>
              <td className="num pr-4 text-right">{px(b?.bid)}</td>
              <td className="num text-right">{px(b?.ask)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-dim">
        Read {new Date(data.readAt).toLocaleString()} · recorded, not live · {data.source}
      </p>
    </section>
  );
}
