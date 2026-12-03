import type { Ticket } from "@edge-desk/ticket";

/**
 * Orders that may be on-chain, held outside the ticket drawer (spec 004, FR-005). Closing the
 * drawer or reloading the page must not forget a signature or an unknown outcome, or the user could
 * place the same order twice. One record per wallet, in localStorage under the wallet address.
 *
 * Stored: the signature (public), a short ticket summary, the state and timestamps. Never a key,
 * a seed phrase or the transaction bytes.
 *
 * A record blocks new orders for its wallet until /api/tx-status resolves it (confirmed / failed)
 * or the user dismisses it, which is allowed only once it is resolved or expired.
 */

export type PendingState = "awaiting-signature" | "sent" | "unknown" | "confirmed" | "failed";

export interface PendingSummary {
  symbol: string;
  side: "long" | "short";
  baseUnits: number;
  worstPriceUsd: number;
  maxSlippageBps: number;
}

export interface PendingOrder {
  v: 1;
  wallet: string;
  ticketId: string;
  state: PendingState;
  /** Set once the wallet returned it; null while (or if) the wallet never answered. */
  signature: string | null;
  summary: PendingSummary;
  createdAtMs: number;
  updatedAtMs: number;
}

/** Minimal Storage surface, so tests can pass a Map-backed fake. */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * After this long an unresolved order may be dismissed: its blockhash (≈150 slots, ~60–90 s) has
 * expired, so it can no longer land if it has not already.
 */
export const PENDING_EXPIRE_MS = 120_000;

const KEY_PREFIX = "edge-desk:pending-order:";
export const pendingKey = (wallet: string) => `${KEY_PREFIX}${wallet}`;

const STATES: readonly PendingState[] = ["awaiting-signature", "sent", "unknown", "confirmed", "failed"];
const SIG = /^[1-9A-HJ-NP-Za-km-z]{32,128}$/;
const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** Validate a parsed record; anything unexpected is dropped rather than trusted. */
export function parsePending(raw: string | null, wallet: string): PendingOrder | null {
  if (!raw) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  const p = v as Partial<PendingOrder> | null;
  const s = p?.summary as Partial<PendingSummary> | undefined;
  if (
    p?.v !== 1 ||
    p.wallet !== wallet ||
    typeof p.ticketId !== "string" ||
    !STATES.includes(p.state as PendingState) ||
    !(p.signature === null || (typeof p.signature === "string" && SIG.test(p.signature))) ||
    !finite(p.createdAtMs) ||
    !finite(p.updatedAtMs) ||
    !s ||
    typeof s.symbol !== "string" ||
    (s.side !== "long" && s.side !== "short") ||
    !finite(s.baseUnits) ||
    !finite(s.worstPriceUsd) ||
    !finite(s.maxSlippageBps)
  ) {
    return null;
  }
  return {
    v: 1,
    wallet,
    ticketId: p.ticketId,
    state: p.state as PendingState,
    signature: p.signature,
    summary: {
      symbol: s.symbol,
      side: s.side,
      baseUnits: s.baseUnits,
      worstPriceUsd: s.worstPriceUsd,
      maxSlippageBps: s.maxSlippageBps,
    },
    createdAtMs: p.createdAtMs,
    updatedAtMs: p.updatedAtMs,
  };
}

export const isResolved = (p: Pick<PendingOrder, "state">): boolean =>
  p.state === "confirmed" || p.state === "failed";

/** True while `p` must block a new order for its wallet. */
export const blocksNewOrder = (p: PendingOrder | null): boolean => p !== null && !isResolved(p);

/** Resolved, or old enough that it can no longer land. */
export const canDismiss = (p: PendingOrder, nowMs: number): boolean =>
  isResolved(p) || nowMs - p.createdAtMs >= PENDING_EXPIRE_MS;

/**
 * What the record should become for a ticket's new state; `undefined` = leave it, `null` = clear
 * it (nothing was sent: rejected in the wallet, or refused before the wallet was asked).
 */
export function pendingFromTicket(
  prev: PendingOrder | null,
  t: Pick<Ticket, "id" | "state" | "signature">,
  wallet: string,
  summary: PendingSummary,
  nowMs: number,
): PendingOrder | null | undefined {
  const same = prev !== null && prev.ticketId === t.id;
  const base = (state: PendingState): PendingOrder => ({
    v: 1,
    wallet,
    ticketId: t.id,
    state,
    signature: t.signature ?? (same ? prev.signature : null),
    summary: same ? prev.summary : summary,
    createdAtMs: same ? prev.createdAtMs : nowMs,
    updatedAtMs: nowMs,
  });
  switch (t.state) {
    case "awaiting-signature":
    case "sent":
    case "unknown":
    case "confirmed":
      return t.state === "awaiting-signature" || same ? base(t.state) : undefined;
    case "failed":
    case "rejected":
      if (!same) return undefined;
      // Sent (or maybe sent) then failed on-chain: resolved. Never left the wallet: nothing to hold.
      return t.signature || prev.signature || prev.state === "unknown" ? base("failed") : null;
    default:
      // Back to quoted/expired/draft straight from the wallet prompt (a rejection): nothing was sent.
      if (same && prev.state === "awaiting-signature" && !prev.signature && !t.signature) return null;
      return undefined;
  }
}

/** Apply a /api/tx-status answer; unchanged while it is still pending or unanswered. */
export function resolveWithStatus(
  p: PendingOrder,
  status: "pending" | "processed" | "confirmed" | "finalized" | "failed" | null,
  nowMs: number,
): PendingOrder {
  if (isResolved(p)) return p;
  if (status === "confirmed" || status === "finalized")
    return { ...p, state: "confirmed", updatedAtMs: nowMs };
  if (status === "failed") return { ...p, state: "failed", updatedAtMs: nowMs };
  // Still nothing after the expiry window: say so instead of "sent".
  if (p.state === "sent" && nowMs - p.createdAtMs >= PENDING_EXPIRE_MS) {
    return { ...p, state: "unknown", updatedAtMs: nowMs };
  }
  return p;
}

export function loadPending(storage: KeyValueStorage, wallet: string): PendingOrder | null {
  try {
    return parsePending(storage.getItem(pendingKey(wallet)), wallet);
  } catch {
    return null;
  }
}

export function savePending(storage: KeyValueStorage, p: PendingOrder): void {
  try {
    storage.setItem(pendingKey(p.wallet), JSON.stringify(p));
  } catch {
    // Quota or private mode: the in-memory copy still blocks for this page.
  }
}

export function clearPending(storage: KeyValueStorage, wallet: string): void {
  try {
    storage.removeItem(pendingKey(wallet));
  } catch {
    // ignore
  }
}

/** Dismiss if allowed; returns whether the record was cleared. */
export function dismissPending(storage: KeyValueStorage, p: PendingOrder, nowMs: number): boolean {
  if (!canDismiss(p, nowMs)) return false;
  clearPending(storage, p.wallet);
  return true;
}
