"use client";
import { Suspense, useState } from "react";
import useSWR from "swr";
import type { IdeasResponse } from "@/lib/types";
import { useNow } from "@/lib/use-now";
import { ConnectTab } from "./connect-tab";
import { CopyTradersTab } from "./copy-traders-tab";
import { EvidenceTab } from "./evidence-tab";
import { HandoffReader, type HandoffState } from "./handoff-reader";
import { IdeaDrawer } from "./idea-drawer";
import { LedgerTab } from "./ledger-tab";
import { ScannerTable } from "./scanner-table";
import { TicketDrawer, type TicketSource } from "./ticket-drawer";
import { WalletButton } from "./wallet";
import { WorldSnapshotPanel } from "./world-snapshot-panel";

const TABS = ["Scanner", "Copy traders", "Ledger", "Evidence", "Connect your agent"] as const;
type Tab = (typeof TABS)[number];

const fetcher = async (url: string): Promise<IdeasResponse> => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

export function Terminal() {
  const [tab, setTab] = useState<Tab>("Scanner");
  const [selected, setSelected] = useState<string | null>(null);
  const [ticket, setTicket] = useState<TicketSource | null>(null);
  const [handoff, setHandoff] = useState<HandoffState | null>(null);
  const { data, error } = useSWR("/api/ideas", fetcher, {
    refreshInterval: 5000,
    keepPreviousData: true,
    revalidateOnFocus: false,
  });
  const now = useNow();
  const idea = data?.ideas.find((i) => i.id === selected) ?? null;

  return (
    <main className="mx-auto flex min-h-screen max-w-[1400px] flex-col gap-3 p-3 md:p-5">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-base font-semibold tracking-tight">Edge Desk</h1>
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-xs text-dim">
            Edge is net of fees, per $1 contract. Every number shows its source and age.
          </p>
          <button
            type="button"
            onClick={() => setTicket({ kind: "manual" })}
            className="rounded border border-line px-2.5 py-1 text-xs text-dim hover:text-ink"
          >
            New Phoenix order
          </button>
          <WalletButton />
        </div>
      </header>

      <Suspense fallback={null}>
        <HandoffReader
          onHandoff={(h) => {
            setHandoff(h);
            setTicket({ kind: "manual", ...(h.ok ? { initial: h.request } : {}) });
          }}
        />
      </Suspense>
      {handoff && (
        <div role="status" className="space-y-1 rounded border border-warn/50 bg-warn/10 px-3 py-2 text-sm">
          {handoff.ok ? (
            <>
              <p className="text-warn">
                Order prepared by a link (e.g. from an AI agent) — unverified. Review every field. Nothing is
                signed until you approve in Solflare.
              </p>
              {handoff.request.note && <p className="text-dim">Note: {handoff.request.note}</p>}
            </>
          ) : (
            <>
              <p className="text-loss">Hand-off link rejected; the order form opened with defaults:</p>
              <ul className="list-disc pl-5 text-dim">
                {handoff.errors.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            </>
          )}
          <button type="button" onClick={() => setHandoff(null)} className="text-xs text-dim hover:text-ink">
            Dismiss
          </button>
        </div>
      )}

      <WorldSnapshotPanel />

      <div role="tablist" aria-label="Views" className="flex gap-1 border-b border-line">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            id={`tab-${t}`}
            aria-selected={tab === t}
            aria-controls="panel"
            onClick={() => setTab(t)}
            className={`-mb-px border-b-2 px-3 py-2 text-sm ${
              tab === t ? "border-accent text-ink" : "border-transparent text-dim hover:text-ink"
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      <section id="panel" role="tabpanel" aria-labelledby={`tab-${tab}`} className="flex-1">
        {tab === "Scanner" && (
          <>
            {/* fixed-height status strip so a changing message never shifts the table */}
            <div className="mb-2 min-h-14 space-y-1" aria-live="polite">
              {data?.dataMode === "fixture" && (
                <p className="rounded border border-warn/50 bg-warn/10 px-3 py-1.5 text-warn">
                  Fixture World data — not tradeable. Phoenix prices are live.
                </p>
              )}
              {error && !data && <p className="text-loss">Scan failed: {error.message}</p>}
              {error && data && (
                <p className="text-warn">Refresh failed ({error.message}); showing last scan.</p>
              )}
              {!data && !error && <p className="text-dim">Scanning…</p>}
              {data && (
                <p className="text-xs text-dim">
                  Scanned {new Date(data.generatedAt).toLocaleTimeString()} · refreshes every 5 s ·{" "}
                  {data.ideas.length} ideas
                </p>
              )}
            </div>
            {data && <ScannerTable ideas={data.ideas} now={now} selected={selected} onSelect={setSelected} />}
          </>
        )}
        {tab === "Copy traders" && <CopyTradersTab onPreview={() => setTicket({ kind: "copy-trade" })} />}
        {tab === "Ledger" && <LedgerTab />}
        {tab === "Evidence" && <EvidenceTab />}
        {tab === "Connect your agent" && <ConnectTab />}
      </section>

      {idea && data && (
        <IdeaDrawer
          idea={idea}
          dataMode={data.dataMode}
          now={now}
          onClose={() => setSelected(null)}
          onHedge={() => setTicket({ kind: "hedge", idea })}
        />
      )}
      {ticket && <TicketDrawer source={ticket} onClose={() => setTicket(null)} />}
    </main>
  );
}
