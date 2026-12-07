"use client";
import type { Idea } from "@edge-desk/core";
import {
  transition as applyEvent,
  canTransition,
  createTicket,
  createTwoLegTicket,
  DEFAULT_TICKET_LIMITS,
  expectedOrderFromSummary,
  isQuoteFresh,
  requoteHoldMs,
  secondsLeft,
  type Ticket,
  TicketError,
  type TicketEvent,
  type TicketLimits,
  type TicketRequest,
  TxCheckError,
  verifyOrderTx,
} from "@edge-desk/ticket";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { approveAction, canAskWallet, lateBySec, nextPollDelay, sameRequest } from "@/lib/approve";
import { fmtAge } from "@/lib/format";
import { hedgePlanForIdea } from "@/lib/hedge-from-idea";
import {
  blocksNewOrder,
  isResolved,
  type PendingOrder,
  type PendingSummary,
  type PendingTx,
  parseLastValidBlockHeight,
  pendingFromTicket,
  resolveWithStatus,
  verifyLastValidBlockHeight,
} from "@/lib/pending-orders";
import {
  checkResponseQuote,
  clientLimits,
  fetchTxStatus,
  quoteFromResponse,
  requestTicket,
  solscanTx,
} from "@/lib/ticket-client";
import type { TicketRouteError, TicketRouteOk } from "@/lib/ticket-route";
import { deriveTraderAccount } from "@/lib/trader-pda";
import {
  acquirePendingSlot,
  fetchConfirmedBlockHeight,
  readPendingOrder,
  updatePendingOrder,
  usePendingOrder,
  withWalletOrderLock,
} from "@/lib/use-pending-order";
import { shortAddress, WalletError } from "@/lib/wallet";
import { useWallet } from "./wallet";

export type TicketSource =
  | { kind: "hedge"; idea: Idea }
  | { kind: "manual"; initial?: TicketRequest }
  | { kind: "copy-trade" };

const SYMBOLS = ["SOL", "BTC", "ETH"] as const;
const MANUAL_DEFAULT: TicketRequest = { symbol: "SOL", side: "long", baseUnits: 0.01, maxSlippageBps: 50 };
const PHOENIX_URL = "https://phoenix.trade";
/** Confirmation polling: every 3 s, backing off on fetch errors; unknown after 90 s, give up after 4 min. */
const POLL_MS = 3_000;
const CONFIRM_UNKNOWN_MS = 90_000;
const CONFIRM_GIVE_UP_MS = 240_000;

const usd = (x: number, digits = 2) =>
  `$${x.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const ago = (iso: string, now: number) => `${fmtAge(Math.max(0, (now - Date.parse(iso)) / 1000))} ago`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sameLimits = (a: TicketLimits, b: TicketLimits) =>
  a.maxNotionalUsd === b.maxNotionalUsd && a.maxSlippageBps === b.maxSlippageBps && a.ttlMs === b.ttlMs;

/** Wall clock at 4 Hz for the expiry countdown. */
function useTick(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const PENDING_LABEL: Record<PendingOrder["state"], string> = {
  "awaiting-signature": "Wallet prompt was open; outcome unknown",
  sent: "Sent, confirming",
  unknown: "Outcome unknown",
  confirmed: "Confirmed",
  failed: "Failed on-chain",
};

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
  unknown: "Outcome unknown",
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
  const [form, setForm] = useState<TicketRequest>(
    plan?.ok ? plan.request : source.kind === "manual" ? (source.initial ?? MANUAL_DEFAULT) : MANUAL_DEFAULT,
  );
  const [sizeText, setSizeText] = useState(String(form.baseUnits));
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const ticketRef = useRef<Ticket | null>(null);
  const [resp, setResp] = useState<TicketRouteOk | null>(null);
  const [error, setError] = useState<TicketRouteError | { code: string; message: string } | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState<"quote" | "sign" | null>(null);
  // The per-wallet pending order lives outside the drawer (localStorage), so closing it, reopening
  // it or reloading keeps the hold on a sent or unknown order.
  const { pending, dismiss } = usePendingOrder(account?.address ?? null);
  /** The ticket this drawer sent to the wallet, for mirroring its state into the pending store. */
  const tracked = useRef<{
    ticketId: string;
    wallet: string;
    summary: PendingSummary;
    tx: PendingTx;
  } | null>(null);
  const [dismissMsg, setDismissMsg] = useState<string | null>(null);

  const commit = useCallback((t: Ticket) => {
    ticketRef.current = t;
    if (alive.current) setTicket(t);
    // Keeps writing after the drawer closed: the wallet may answer later.
    // Only ever changes the record this drawer created (same recordId), inside the wallet's lock.
    const tr = tracked.current;
    if (tr && tr.ticketId === t.id) {
      void updatePendingOrder(tr.wallet, tr.tx.recordId, (cur) =>
        pendingFromTicket(cur, t, tr.wallet, tr.summary, Date.now(), tr.tx),
      );
    }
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

  // Resume confirmation of a pending order this drawer is not already polling (reopened or reloaded).
  useEffect(() => {
    if (!pending?.signature || isResolved(pending)) return;
    if (tracked.current?.ticketId === pending.ticketId && alive.current) return;
    const { signature, wallet, recordId } = pending;
    let cancelled = false;
    void (async () => {
      let delay = POLL_MS;
      const startedAt = Date.now();
      while (!cancelled && Date.now() - startedAt < CONFIRM_GIVE_UP_MS) {
        await sleep(delay);
        if (cancelled) return;
        const status = await fetchTxStatus(signature);
        delay = nextPollDelay(delay, status !== null);
        if (cancelled) return;
        let gone = false;
        let done = false;
        await updatePendingOrder(wallet, recordId, (cur) => {
          if (cur.signature !== signature) {
            gone = true;
            return undefined;
          }
          const next = resolveWithStatus(cur, status, Date.now());
          done = isResolved(next);
          return next !== cur ? next : undefined;
        });
        const cur = readPendingOrder(wallet);
        if (gone || done || !cur || cur.recordId !== recordId || isResolved(cur)) return;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pending]);

  /** Apply an event now; an illegal move keeps the ticket, shows the reason and throws. */
  function step(t: Ticket, event: TicketEvent): Ticket {
    try {
      return applyEvent(t, event, Date.now());
    } catch (err) {
      if (err instanceof TicketError) setError({ code: err.code, message: err.message });
      throw err;
    }
  }

  const origin = source.kind === "hedge" ? "hedge" : source.kind === "manual" ? "manual" : "copy-trade";

  /** The ticket for the current form, as a draft (edited when the form changed). */
  function draftFor(request: TicketRequest): Ticket | null {
    const t = ticketRef.current;
    try {
      if (!t) return createTicket({ id: crypto.randomUUID(), origin, dataMode, request, nowMs: Date.now() });
      return sameRequest(t.request, request) ? t : step(t, { type: "edit", request });
    } catch (err) {
      if (err instanceof TicketError) setError({ code: err.code, message: err.message });
      return null;
    }
  }

  const fail = (t: Ticket, e: { code: string; message: string }) => {
    setError(e);
    if (canTransition(t.state, "failed")) commit(step(t, { type: "fail", failure: e }));
  };

  /** Build + simulate on the server and show it. Never continues to the wallet. */
  async function quote(from: Ticket): Promise<void> {
    if (!account || blocksNewOrder(readPendingOrder(account.address))) return;
    setBusy("quote");
    setError(null);
    setWarning(null);
    try {
      const r = await requestTicket(from.request, account.address);
      const receivedAt = Date.now();
      if (!alive.current) return;
      if (!r.ok) {
        fail(from, r.error);
        return;
      }
      // Re-check the response in the browser (size cap, oracle, notional) before holding it.
      const refused = checkResponseQuote(r.data);
      if (refused) {
        fail(from, refused);
        return;
      }
      // Hold the ticket to the server's limits where stricter, never looser than the client policy.
      // Non-null: checkResponseQuote already refused malformed limits.
      const limits = clientLimits(r.data.limits) as TicketLimits;
      let base = from;
      if (!sameLimits(from.limits, limits)) {
        base = createTicket({
          id: from.id,
          origin: from.origin,
          dataMode: from.dataMode,
          request: from.request,
          limits,
          nowMs: receivedAt,
        });
      }
      let t = step(base, { type: "quote", quote: quoteFromResponse(r.data, receivedAt) });
      t = step(t, { type: "simulated" });
      setResp(r.data);
      commit(t);
    } catch {
      // TicketError already surfaced by step().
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

  /**
   * Poll the signature until it settles. Fetch errors (network, 429) back off instead of ending
   * the loop; a send with no answer after 90 s becomes "unknown"; a later "failed" settles it.
   */
  async function confirm(start: Ticket, signature: string): Promise<void> {
    let t = start;
    const startedAt = Date.now();
    let delay = POLL_MS;
    while (alive.current && Date.now() - startedAt < CONFIRM_GIVE_UP_MS) {
      await sleep(delay);
      if (t.state === "sent" && Date.now() - startedAt >= CONFIRM_UNKNOWN_MS) {
        t = step(t, { type: "unknown", reason: "no confirmation after 90 s" });
        commit(t);
        setWarning("No confirmation yet. The order may still land: check Solscan before trading again.");
      }
      const status = await fetchTxStatus(signature);
      delay = nextPollDelay(delay, status !== null);
      if (status === "confirmed" || status === "finalized") {
        commit(step(t, { type: "confirmed" }));
        setWarning(null);
        return;
      }
      if (status === "failed") {
        // Settles an unknown outcome too: nothing landed, so the re-quote hold no longer applies.
        fail(t, { code: "tx-failed", message: "The transaction landed but failed on-chain." });
        setWarning(null);
        return;
      }
    }
  }

  async function onApprove() {
    const t0 = ticketRef.current;
    const data = resp;
    if (!t0 || !data || !account) return;
    const action = approveAction({
      ticket: t0,
      summary: data.summary,
      formMatches: sameRequest(form, t0.request),
      hasAccount: true,
      busy: busy !== null,
      nowMs: Date.now(),
    });
    if (action.kind === "disabled") return;
    if (action.kind === "requote") {
      // Rebuild and show; the user approves the new numbers with a second click.
      await quote(t0);
      return;
    }

    setError(null);
    setWarning(null);
    setBusy("sign");
    let t = t0;
    try {
      // The exact bytes, against the connected account and our own derivation of its trader PDA,
      // right before the prompt. The server's claimed trader account must match too.
      // The order in the bytes must be the summary shown, and the summary the user's own request.
      try {
        const traderAccount = await deriveTraderAccount(account.address);
        if (data.summary.traderAccount !== traderAccount) throw new TxCheckError("trader-account");
        const expected = expectedOrderFromSummary(data.summary, t0.request);
        verifyOrderTx(data.txBase64, {
          feePayer: account.address,
          traderAccount,
          order: expected.order,
          recentBlockhash: expected.recentBlockhash,
        });
      } catch (err) {
        fail(t, {
          code: "unsafe-transaction",
          message: err instanceof TxCheckError ? err.message : "The transaction failed its safety check.",
        });
        return;
      }
      // Server-supplied: parse strictly and refuse the ticket otherwise (fail closed), or a "0" or ""
      // would let the pending order be dismissed at once. Then bound it by the chain's current
      // confirmed height (read independently): a claimed height already past, or far ahead, is refused.
      const claimed = parseLastValidBlockHeight(data.summary.lastValidBlockHeight);
      const lvbh =
        claimed === null ? null : verifyLastValidBlockHeight(claimed, await fetchConfirmedBlockHeight());
      if (lvbh === null) {
        fail(t, {
          code: "unsafe-transaction",
          message:
            claimed === null
              ? "The ticket's expiry block (lastValidBlockHeight) is missing or malformed."
              : "The ticket's expiry block (lastValidBlockHeight) does not match the chain, or the chain could not be read.",
        });
        return;
      }
      // Throws ticket-expired past the client deadline: no prompt opens after it.
      const asking = step(t, { type: "request-signature" });
      const track = {
        ticketId: asking.id,
        wallet: account.address,
        summary: {
          symbol: data.summary.symbol,
          side: data.summary.side,
          baseUnits: data.summary.baseUnits,
          worstPriceUsd: data.summary.worstPriceUsd,
          maxSlippageBps: data.summary.maxSlippageBps,
        },
        tx: {
          recordId: crypto.randomUUID(),
          // Checked above against the transaction bytes (verifyOrderTx).
          blockhash: data.summary.recentBlockhash,
          lastValidBlockHeight: lvbh,
        },
      };
      // One order per wallet at a time, across tabs: an exclusive Web Lock around re-reading the
      // store, writing the pending record (read back), the wallet prompt and storing the signature.
      // No Web Locks or a record that cannot be stored: refuse before the wallet is asked.
      const locked = await withWalletOrderLock(account.address, async () => {
        // Re-checked here, after the async checks above: no pending record and no prompt once expired.
        if (!canAskWallet(data.summary, asking.quote, Date.now())) return { kind: "expired" as const };
        const record = pendingFromTicket(
          readPendingOrder(account.address),
          asking,
          track.wallet,
          track.summary,
          Date.now(),
          track.tx,
        );
        if (!record) return { kind: "storage" as const };
        const slot = acquirePendingSlot(record);
        if (slot !== "ok") return { kind: slot };
        t = asking;
        tracked.current = track;
        commit(t);
        let signature: string;
        try {
          signature = await signAndSend(data.txBase64, account.address);
        } catch (err) {
          if (err instanceof WalletError && err.code === "rejected") {
            t = step(step(t, { type: "reject" }), { type: "reopen" });
            commit(t);
            setError({ code: "rejected", message: err.message });
          } else if (err instanceof WalletError && err.code !== "wallet-error") {
            // Refused before the wallet was asked (mismatch, network, support): nothing was sent.
            fail(t, { code: err.code, message: err.message });
          } else {
            // Not a rejection: the wallet may have sent it anyway.
            t = step(t, { type: "unknown", reason: err instanceof Error ? err.message : "wallet error" });
            commit(t);
            setWarning(
              "The wallet reported an error, but the order may have been sent — check your wallet and " +
                "Solscan before retrying. New quotes are blocked for 90 s.",
            );
          }
          return { kind: "done" as const };
        }
        if (t.quote && lateBySec(t.quote, Date.now()) > 0) {
          setWarning(
            `The wallet answered ${lateBySec(t.quote, Date.now())}s after the ticket expired. The order was ` +
              "sent with its original price limit; check the fill.",
          );
        }
        t = step(t, { type: "sent", signature });
        commit(t);
        return { kind: "sent" as const, signature };
      });
      if (locked.kind === "no-locks") {
        setError({
          code: "no-web-locks",
          message:
            "This browser cannot lock orders across tabs (Web Locks API), so Edge Desk will not open the " +
            "wallet. Use a current Chrome, Firefox, Safari or Edge.",
        });
        return;
      }
      if (locked.kind === "busy") {
        setError({ code: "pending-order", message: "Another tab is placing an order for this wallet." });
        return;
      }
      const r = locked.value;
      if (r.kind === "expired") {
        setError({
          code: "ticket-expired",
          message:
            "The quote expired before the wallet opened, so it was not asked to sign. Refresh the quote and review it.",
        });
        return;
      }
      if (r.kind === "pending") {
        setError({ code: "pending-order", message: "An earlier order for this wallet is still pending." });
        return;
      }
      if (r.kind === "storage") {
        setError({
          code: "storage-unavailable",
          message:
            "The pending order could not be saved in this browser (storage full or blocked), so the wallet " +
            "was not asked to sign. Allow site storage and try again.",
        });
        return;
      }
      if (r.kind !== "sent") return;
      const signature = r.signature;
      await confirm(t, signature);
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
  const holdSec = ticket ? Math.ceil(requoteHoldMs(ticket, now) / 1000) : 0;
  const pendingBlocks = blocksNewOrder(pending);
  const showPending =
    !!pending && (pending.ticketId !== ticket?.id || pending.state === "unknown" || !ticket);
  const locked =
    pendingBlocks ||
    state === "awaiting-signature" ||
    state === "sent" ||
    state === "confirmed" ||
    holdSec > 0 ||
    busy !== null;
  const blocked =
    source.kind === "copy-trade"
      ? "Copy-trade tickets arrive with spec 008."
      : plan && !plan.ok
        ? plan.reason
        : null;
  const canQuote = !blocked && !!account && !locked && dataMode === "live";
  const formMatches = !!ticket && sameRequest(form, ticket.request);
  const action = approveAction({
    ticket,
    summary: s ?? null,
    formMatches,
    hasAccount: !!account,
    busy: busy !== null,
    pendingOrder: pendingBlocks,
    nowMs: now,
  });
  const limits = ticket?.limits ?? DEFAULT_TICKET_LIMITS;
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

        {showPending && pending && (
          <div
            role="status"
            className="mt-4 rounded border border-warn/60 bg-warn/10 px-3 py-2 text-xs text-warn"
          >
            <p>
              {isResolved(pending) ? "Last order" : "Pending order"}: {pending.summary.side}{" "}
              {pending.summary.baseUnits} {pending.summary.symbol}, limit {usd(pending.summary.worstPriceUsd)}{" "}
              · {PENDING_LABEL[pending.state]} · {fmtAge(Math.max(0, (now - pending.createdAtMs) / 1000))} ago
            </p>
            {pending.signature && (
              <a
                className="num mt-1 inline-block underline"
                href={solscanTx(pending.signature)}
                target="_blank"
                rel="noreferrer"
              >
                {shortAddress(pending.signature)} on Solscan
              </a>
            )}
            {pendingBlocks && (
              <p className="mt-1">New orders for this wallet are blocked until it resolves.</p>
            )}
            {!pending.signature && !isResolved(pending) && (
              <p className="mt-1">
                No signature was returned: check your wallet's activity or the explorer for this wallet before
                trading again.
              </p>
            )}
            <button
              type="button"
              onClick={async () => setDismissMsg(await dismiss())}
              className="mt-2 rounded border border-line px-2 py-0.5 text-dim hover:text-ink"
            >
              {isResolved(pending) ? "Dismiss" : "Dismiss (checks it can no longer land)"}
            </button>
            {dismissMsg && <p className="mt-1">Not dismissed: {dismissMsg}</p>}
          </div>
        )}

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
            {plan.hedge.notionalUsd > limits.maxNotionalUsd && (
              <p className="text-warn">
                Above the {usd(limits.maxNotionalUsd, 0)} demo limit: reduce the size to quote it.
              </p>
            )}
          </div>
        )}

        {source.kind === "copy-trade" && (
          <p className="mt-3 text-dim">
            Copying a trader is manual: pick a market and side yourself. Nothing is copied or placed
            automatically.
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
              <span className="text-dim">Max slippage (bps, ≤ {limits.maxSlippageBps})</span>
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

        {warning && (
          <div
            role="alert"
            className="mt-4 rounded border border-warn/60 bg-warn/10 px-3 py-2 text-xs text-warn"
          >
            <p>⚠ {warning}</p>
            {account && (
              <a
                className="mt-1 inline-block underline"
                href={`https://solscan.io/account/${account.address}`}
                target="_blank"
                rel="noreferrer"
              >
                Your recent transactions on Solscan
              </a>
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
            disabled={action.kind === "disabled"}
            onClick={() => void onApprove()}
            className="w-full rounded border border-accent px-3 py-2 text-ink hover:bg-accent/10 disabled:cursor-not-allowed disabled:border-line disabled:text-dim disabled:opacity-60"
          >
            {busy === "sign"
              ? state === "sent"
                ? "Confirming…"
                : "Approve in your wallet…"
              : busy === "quote"
                ? "Building and simulating…"
                : action.kind === "requote"
                  ? "Refresh quote to review"
                  : `Approve in ${wallet?.name ?? "Solflare"}`}
          </button>
          {action.kind !== "sign" && action.why && <p className="mt-2 text-xs text-dim">{action.why}</p>}
          <p className="mt-2 text-xs text-dim">
            You sign in your wallet; Edge Desk never holds keys. Limits: {usd(limits.maxNotionalUsd, 0)}{" "}
            notional, {limits.maxSlippageBps} bps slippage, {limits.ttlMs / 1000} s expiry.
          </p>
        </div>
      </aside>
    </>
  );
}
