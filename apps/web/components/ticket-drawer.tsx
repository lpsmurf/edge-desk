"use client";
import type { Idea } from "@edge-desk/core";
import {
  transition as applyEvent,
  canTransition,
  createTicket,
  createTwoLegTicket,
  DEFAULT_TICKET_LIMITS,
  isQuoteFresh,
  secondsLeft,
  type Ticket,
  TicketError,
  type TicketEvent,
  type TicketRequest,
} from "@edge-desk/ticket";
import { assertTicketFresh } from "@edge-desk/venue-phoenix/fresh";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fmtAge } from "@/lib/format";
import { hedgePlanForIdea } from "@/lib/hedge-from-idea";
import { fetchTxStatus, quoteFromResponse, requestTicket, solscanTx } from "@/lib/ticket-client";
import type { TicketRouteError, TicketRouteOk } from "@/lib/ticket-route";
import { shortAddress, WalletError } from "@/lib/wallet";
import { useWallet } from "./wallet";

export type TicketSource = { kind: "hedge"; idea: Idea } | { kind: "manual" } | { kind: "copy-trade" };

const SYMBOLS = ["SOL", "BTC", "ETH"] as const;
const MANUAL_DEFAULT: TicketRequest = { symbol: "SOL", side: "long", baseUnits: 0.01, maxSlippageBps: 50 };
const PHOENIX_URL = "https://phoenix.trade";

const usd = (x: number, digits = 2) =>
  `$${x.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const ago = (iso: string, now: number) => `${fmtAge(Math.max(0, (now - Date.parse(iso)) / 1000))} ago`;

/** Wall clock at 4 Hz for the expiry countdown. */
function useTick(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const STATE_LABEL: Record<Ticket["state"], string> = {
  draft: "Draft",
  quoted: "Quoted",
  simulated: "Simulated, ready to approve",
  "awaiting-signature": "Waiting for the wallet",
  sent: "Sent, confirming",
  confirmed: "Confirmed",
  failed: "Failed",
  expired: "Expired",
  rejected: "Rejected",
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <tr className="border-t border-line/60 align-top">
      <th scope="row" className="py-1 pr-2 text-left font-normal text-dim">
        {label}
      </th>
      <td className="num py-1">{children}</td>
    </tr>
  );
}

export function TicketDrawer({ source, onClose }: { source: TicketSource; onClose: () => void }) {
  const { account, wallet, signAndSend } = useWallet();
  const now = useTick(250);
  const ref = useRef<HTMLElement>(null);
  const alive = useRef(true);

  const plan = useMemo(
    () => (source.kind === "hedge" ? hedgePlanForIdea(source.idea, Date.now()) : null),
    [source],
  );
  const dataMode = source.kind === "hedge" ? source.idea.dataMode : "live";
  const [form, setForm] = useState<TicketRequest>(plan?.ok ? plan.request : MANUAL_DEFAULT);
  const [sizeText, setSizeText] = useState(String(form.baseUnits));
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const ticketRef = useRef<Ticket | null>(null);
  const [resp, setResp] = useState<TicketRouteOk | null>(null);
  const [error, setError] = useState<TicketRouteError | { code: string; message: string } | null>(null);
  const [busy, setBusy] = useState<"quote" | "sign" | null>(null);

  const commit = useCallback((t: Ticket) => {
    ticketRef.current = t;
    if (alive.current) setTicket(t);
  }, []);

  // onClose changes identity on every parent render; read it through a ref so focus stays put.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    alive.current = true;
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCloseRef.current();
    window.addEventListener("keydown", onKey);
    return () => {
      alive.current = false;
      window.removeEventListener("keydown", onKey);
      prev?.focus?.();
    };
  }, []);

  // The countdown ends the quote; the state machine refuses to sign a stale one anyway.
  useEffect(() => {
    const t = ticketRef.current;
    if (t?.quote && (t.state === "quoted" || t.state === "simulated") && !isQuoteFresh(t.quote, now)) {
      commit(applyEvent(t, { type: "expire" }, now));
    }
  }, [now, commit]);

  /** Apply an event now; an illegal move keeps the ticket, shows the reason and throws. */
  function step(t: Ticket, event: TicketEvent): Ticket {
    try {
      return applyEvent(t, event, Date.now());
    } catch (err) {
      if (err instanceof TicketError) setError({ code: err.code, message: err.message });
      throw err;
    }
  }

  /** The ticket for the current form, as a draft (edited when the form changed). */
  function draftFor(request: TicketRequest): Ticket | null {
    const t = ticketRef.current;
    try {
      if (!t) {
        return createTicket({
          id: crypto.randomUUID(),
          origin: source.kind === "hedge" ? "hedge" : source.kind === "manual" ? "manual" : "copy-trade",
          dataMode,
          request,
          nowMs: Date.now(),
        });
      }
      const same = JSON.stringify(t.request) === JSON.stringify(request);
      return same ? t : step(t, { type: "edit", request });
    } catch (err) {
      if (err instanceof TicketError) setError({ code: err.code, message: err.message });
      return null;
    }
  }

  const fail = (t: Ticket, e: { code: string; message: string }) => {
    setError(e);
    if (canTransition(t.state, "failed")) commit(step(t, { type: "fail", failure: e }));
  };

  /** Build + simulate on the server; returns the simulated ticket or null. */
  async function quote(from: Ticket): Promise<{ t: Ticket; data: TicketRouteOk } | null> {
    if (!account) return null;
    setBusy("quote");
    setError(null);
    try {
      const r = await requestTicket(from.request, account.address);
      if (!alive.current) return null;
      if (!r.ok) {
        fail(from, r.error);
        return null;
      }
      let t = step(from, { type: "quote", quote: quoteFromResponse(r.data) });
      t = step(t, { type: "simulated" });
      setResp(r.data);
      commit(t);
      return { t, data: r.data };
    } catch {
      return null;
    } finally {
      if (alive.current) setBusy(null);
    }
  }

  async function onQuote() {
    const t = draftFor(form);
    if (t) {
      commit(t);
      await quote(t);
    }
  }

  async function onApprove() {
    let t = ticketRef.current;
    let data = resp;
    if (!t || !data || !account) return;
    setError(null);
    // FR-003: fresh, simulated ticket or no prompt. Rebuild once if it expired, then go on.
    let fresh = false;
    try {
      assertTicketFresh(data.summary, Date.now());
      fresh = t.state === "simulated";
    } catch {
      fresh = false;
    }
    if (!fresh) {
      if (t.quote && canTransition(t.state, "expired") && !isQuoteFresh(t.quote, Date.now())) {
        t = step(t, { type: "expire" });
        commit(t);
      }
      const again = await quote(t);
      if (!again) return;
      ({ t, data } = again);
      try {
        assertTicketFresh(data.summary, Date.now());
      } catch {
        setError({ code: "ticket-expired", message: "The ticket expired again; open it again." });
        return;
      }
    }

    setBusy("sign");
    try {
      t = step(t, { type: "request-signature" });
      commit(t);
      let signature: string;
      try {
        signature = await signAndSend(data.txBase64, data.summary.feePayer);
      } catch (err) {
        if (err instanceof WalletError && err.code === "rejected") {
          t = step(step(t, { type: "reject" }), { type: "reopen" });
          commit(t);
          setError({ code: "rejected", message: err.message });
        } else {
          fail(t, {
            code: err instanceof WalletError ? err.code : "wallet-error",
            message: err instanceof Error ? err.message : "Wallet error.",
          });
        }
        return;
      }
      t = step(t, { type: "sent", signature });
      commit(t);
      for (let i = 0; i < 45 && alive.current; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const status = await fetchTxStatus(signature);
        if (status === "confirmed" || status === "finalized") {
          commit(step(t, { type: "confirmed" }));
          return;
        }
        if (status === "failed") {
          fail(t, { code: "tx-failed", message: "The transaction landed but failed on-chain." });
          return;
        }
      }
    } catch {
      // TicketError already surfaced by step().
    } finally {
      if (alive.current) setBusy(null);
    }
  }

  const s = resp?.summary;
  const m = resp?.margin;
  const left = ticket ? secondsLeft(ticket, now) : 0;
  const state = ticket?.state ?? "draft";
  const locked = state === "awaiting-signature" || state === "sent" || state === "confirmed" || busy !== null;
  const blocked =
    source.kind === "copy-trade"
      ? "Copy-trade tickets arrive with spec 008."
      : plan && !plan.ok
        ? plan.reason
        : null;
  const canQuote = !blocked && !!account && !locked && dataMode === "live";
  const canApprove =
    !!account && !!resp && (state === "simulated" || state === "quoted" || state === "expired") && !busy;
  const twoLeg =
    source.kind === "hedge"
      ? createTwoLegTicket({ worldAvailable: false, hedgeAvailable: !!plan?.ok, walletSignsAll: false })
      : null;
  const input = "w-full rounded border border-line bg-bg px-2 py-1 text-sm disabled:opacity-60";

  return (
    <>
      <button
        type="button"
        aria-label="Close ticket"
        onClick={onClose}
        className="fixed inset-0 z-30 cursor-default bg-black/50"
      />
      <aside
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-label="Phoenix order ticket"
        className="fixed inset-y-0 right-0 z-40 w-full max-w-md overflow-y-auto border-l border-line bg-panel p-5 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold">
              {source.kind === "hedge"
                ? `Hedge on Phoenix · ${source.idea.marketTicker} ${source.idea.outcome}`
                : source.kind === "manual"
                  ? "Phoenix market order"
                  : "Copy trade"}
            </h2>
            <p className="text-xs text-dim" aria-live="polite">
              {STATE_LABEL[state]}
              {ticket?.quote && (state === "quoted" || state === "simulated") && ` · expires in ${left}s`}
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

        {blocked && (
          <p className="mt-4 rounded border border-warn/50 bg-warn/10 px-3 py-2 text-warn">{blocked}</p>
        )}

        {source.kind === "hedge" && plan?.ok && (
          <div className="mt-4 space-y-1 text-xs text-dim">
            <p>
              Offsets the price sensitivity of {plan.contracts.toFixed(1)} {source.idea.outcome} contracts
              (stake {usd(source.idea.suggestedStakeCash)}): {plan.hedge.side} {plan.hedge.baseUnits}{" "}
              {plan.request.symbol}, ≈{usd(plan.hedge.notionalUsd)} notional
              {plan.hedge.notionalToStake !== null &&
                ` (${plan.hedge.notionalToStake.toFixed(1)}× the stake)`}
              .
            </p>
            {plan.hedge.unstable && (
              <p className="text-warn">
                ⚠ Unstable: near expiry and near the open price the hedge size jumps (high gamma). Not
                pre-selected.
              </p>
            )}
            {plan.hedge.notionalUsd > DEFAULT_TICKET_LIMITS.maxNotionalUsd && (
              <p className="text-warn">
                Above the {usd(DEFAULT_TICKET_LIMITS.maxNotionalUsd, 0)} demo limit: reduce the size to quote
                it.
              </p>
            )}
          </div>
        )}

        {source.kind === "copy-trade" && (
          <p className="mt-3 text-dim">
            Copying a trader&apos;s position needs the leaderboard (spec 008). Use a manual order meanwhile.
          </p>
        )}

        {source.kind !== "copy-trade" && !(plan && !plan.ok) && (
          <form
            className="mt-4 grid grid-cols-2 gap-2 text-xs"
            onSubmit={(e) => {
              e.preventDefault();
              void onQuote();
            }}
          >
            <label className="space-y-1">
              <span className="text-dim">Market</span>
              <select
                className={input}
                disabled={locked || source.kind === "hedge"}
                value={form.symbol}
                onChange={(e) => setForm({ ...form, symbol: e.target.value })}
              >
                {SYMBOLS.map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-dim">Side</span>
              <select
                className={input}
                disabled={locked || source.kind === "hedge"}
                value={form.side}
                onChange={(e) => setForm({ ...form, side: e.target.value as TicketRequest["side"] })}
              >
                <option value="long">long (buy)</option>
                <option value="short">short (sell)</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-dim">Size ({form.symbol})</span>
              <input
                className={`${input} num text-left`}
                inputMode="decimal"
                disabled={locked}
                value={sizeText}
                onChange={(e) => {
                  setSizeText(e.target.value);
                  setForm({ ...form, baseUnits: Number(e.target.value) });
                }}
              />
            </label>
            <label className="space-y-1">
              <span className="text-dim">Max slippage (bps, ≤ {DEFAULT_TICKET_LIMITS.maxSlippageBps})</span>
              <input
                className={`${input} num text-left`}
                inputMode="numeric"
                disabled={locked}
                value={form.maxSlippageBps}
                onChange={(e) => setForm({ ...form, maxSlippageBps: Number(e.target.value) })}
              />
            </label>
            <button
              type="submit"
              disabled={!canQuote}
              className="col-span-2 rounded border border-line px-3 py-1.5 text-sm hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy === "quote" ? "Building and simulating…" : resp ? "Re-quote" : "Get quote"}
            </button>
            {!account && (
              <p className="col-span-2 text-warn">Connect a wallet to quote: the order is built for it.</p>
            )}
            {dataMode === "fixture" && (
              <p className="col-span-2 text-warn">Fixture World data: this ticket can never be quoted.</p>
            )}
          </form>
        )}

        {s && (
          <>
            <h3 className="mb-1.5 mt-5 text-xs font-medium uppercase tracking-wide text-dim">Order</h3>
            <table className="w-full text-xs">
              <tbody>
                <Row label="Side · size">
                  {s.side} {s.baseUnits} {s.symbol} ({s.baseLots} lots)
                </Row>
                <Row label="Phoenix mark">
                  {usd(s.markPriceUsd)} · Phoenix · {ago(s.markFetchedAt, now)}
                </Row>
                <Row label="Worst price">
                  {usd(s.worstPriceUsd)} ({s.maxSlippageBps} bps)
                </Row>
                <Row label="Notional">{usd(s.notionalUsd)}</Row>
                <Row label="Est. fees">
                  {usd(s.estFeeUsd, 4)} (taker {(s.takerFeeRate * 100).toFixed(3)}%)
                </Row>
                <Row label="Max fees">{usd(s.maxFeeUsd, 4)}</Row>
                <Row label="Builder fee">
                  {s.flight
                    ? `${usd(s.builderFeeUsd, 4)} (${s.builderBps} bps, Flight)`
                    : "none (not routed via Flight)"}
                </Row>
                <Row label="Fee payer">{shortAddress(s.feePayer)}</Row>
                <Row label="Built">{ago(s.builtAt, now)}</Row>
              </tbody>
            </table>

            <h3 className="mb-1.5 mt-5 text-xs font-medium uppercase tracking-wide text-dim">
              Margin preview
            </h3>
            {m?.available ? (
              <table className="w-full text-xs">
                <tbody>
                  <Row label="Margin required">{usd(m.marginRequiredUsd)}</Row>
                  <Row label="Free collateral after">{usd(m.freeCollateralAfterUsd)}</Row>
                  <Row label="Est. liquidation">
                    {m.estLiquidationPriceUsd === null ? "none" : usd(m.estLiquidationPriceUsd)}
                  </Row>
                  <Row label="Risk tier after">{m.riskTierAfter}</Row>
                  <Row label="Source">Phoenix margin calc, worst-price fill · {ago(m.computedAt, now)}</Row>
                </tbody>
              </table>
            ) : (
              <p className="text-xs text-dim">Not available ({m?.reason ?? "unknown"}).</p>
            )}
            {resp?.simulation && (
              <p className="mt-2 text-xs text-dim">
                Simulated on Solana mainnet: ok
                {resp.simulation.unitsConsumed !== null &&
                  `, ${resp.simulation.unitsConsumed.toLocaleString()} CU`}{" "}
                · {ago(resp.simulation.simulatedAt, now)}
              </p>
            )}
          </>
        )}

        {twoLeg && (
          <>
            <h3 className="mb-1.5 mt-5 text-xs font-medium uppercase tracking-wide text-dim">
              Two-leg ticket
            </h3>
            <ol className="space-y-1 text-xs">
              <li className="flex justify-between gap-2 rounded border border-line/60 px-2 py-1 opacity-60">
                <span>1. World: buy {source.kind === "hedge" ? source.idea.outcome : ""}</span>
                <span className="text-warn">disabled · {twoLeg.world.reason}</span>
              </li>
              <li className="flex justify-between gap-2 rounded border border-line/60 px-2 py-1">
                <span>2. Phoenix hedge</span>
                <span className="text-dim">
                  {twoLeg.hedge.status === "ready" ? "this ticket" : twoLeg.hedge.reason}
                </span>
              </li>
            </ol>
            <p className="mt-1 text-xs text-dim">
              With a World key both legs are approved together, World first; if it fails the hedge is not
              sent.
            </p>
          </>
        )}

        {error && (
          <div
            role="alert"
            className="mt-4 rounded border border-loss/50 bg-loss/10 px-3 py-2 text-xs text-loss"
          >
            <p>
              {error.message} <span className="text-dim">({error.code})</span>
            </p>
            {"onboarding" in error && error.onboarding && (
              <p className="mt-1 text-dim">
                {error.onboarding}{" "}
                <a className="underline" href={PHOENIX_URL} target="_blank" rel="noreferrer">
                  Open Phoenix
                </a>
              </p>
            )}
            {"logs" in error && error.logs && error.logs.length > 0 && (
              <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap text-[11px] text-dim">
                {error.logs.join("\n")}
              </pre>
            )}
          </div>
        )}

        {ticket?.signature && (
          <p className="mt-4 text-xs">
            Signature{" "}
            <a
              className="num text-accent underline"
              href={solscanTx(ticket.signature)}
              target="_blank"
              rel="noreferrer"
            >
              {shortAddress(ticket.signature)}
            </a>{" "}
            on Solscan · {STATE_LABEL[state]}
          </p>
        )}

        <div className="mt-6">
          <button
            type="button"
            disabled={!canApprove}
            onClick={() => void onApprove()}
            className="w-full rounded border border-accent px-3 py-2 text-ink hover:bg-accent/10 disabled:cursor-not-allowed disabled:border-line disabled:text-dim disabled:opacity-60"
          >
            {busy === "sign"
              ? state === "sent"
                ? "Confirming…"
                : "Approve in your wallet…"
              : `Approve in ${wallet?.name ?? "Solflare"}`}
          </button>
          <p className="mt-2 text-xs text-dim">
            You sign in your wallet; Edge Desk never holds keys. Limits:{" "}
            {usd(DEFAULT_TICKET_LIMITS.maxNotionalUsd, 0)} notional, {DEFAULT_TICKET_LIMITS.maxSlippageBps}{" "}
            bps slippage, {DEFAULT_TICKET_LIMITS.ttlMs / 1000} s expiry.
          </p>
        </div>
      </aside>
    </>
  );
}
