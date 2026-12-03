import { isPublicKey, type Ticket } from "@edge-desk/ticket";

/**
 * Orders that may be on-chain, held outside the ticket drawer (spec 004, FR-005). Closing the
 * drawer or reloading the page must not forget a signature or an unknown outcome, or the user could
 * place the same order twice. One record per wallet, in localStorage under the wallet address.
 *
 * Stored: the signature (public), a short ticket summary, the state and timestamps. Never a key,
 * a seed phrase or the transaction bytes.
 *
 * A record blocks new orders for its wallet until /api/tx-status resolves it (confirmed / failed)
 * or the user dismisses it, which is allowed only once it is resolved or provably cannot land: the
 * finalized block height is past the transaction's lastValidBlockHeight, the chain reports its
 * blockhash as no longer valid (at "confirmed"), and the signature is still not found. Wall-clock
 * time alone never allows a dismissal. The stored lastValidBlockHeight is the server's claim only
 * after {@link verifyLastValidBlockHeight} bounded it against the chain's current height.
 *
 * Fail closed: the record for a new order is written and read back inside an exclusive Web Lock
 * per wallet before the wallet is asked to sign. No Web Locks or no working localStorage: no order.
 * Every later change (state mirror, status resolve, dismissal) also runs inside that lock and only
 * applies to the record it was meant for, matched by {@link PendingOrder.recordId}
 * (see {@link updatePendingLocked}).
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
  /**
   * Unique per wallet prompt; a lock-held change applies only while the stored record still has it.
   * Records written before it existed get a stable id derived from ticket and creation time.
   */
  recordId: string;
  state: PendingState;
  /** Set once the wallet returned it; null while (or if) the wallet never answered. */
  signature: string | null;
  summary: PendingSummary;
  /**
   * The transaction's lastValidBlockHeight (from the ticket's blockhash); null when unknown, e.g. a
   * record written before it was stored. Unknown means no dismissal until the status resolves.
   */
  lastValidBlockHeight: number | null;
  /** The transaction's recent blockhash; null when unknown (older record): no dismissal then. */
  blockhash: string | null;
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
 * After this long an unanswered "sent" order is labelled "unknown" (its blockhash has most likely
 * expired). A label only: it does not allow a dismissal; see {@link canDismiss}.
 */
export const PENDING_EXPIRE_MS = 120_000;

const KEY_PREFIX = "edge-desk:pending-order:";
export const pendingKey = (wallet: string) => `${KEY_PREFIX}${wallet}`;

const STATES: readonly PendingState[] = ["awaiting-signature", "sent", "unknown", "confirmed", "failed"];
const SIG = /^[1-9A-HJ-NP-Za-km-z]{32,128}$/;
const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const height = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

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
    !(p.recordId === undefined || (typeof p.recordId === "string" && p.recordId.length > 0)) ||
    !(p.blockhash === undefined || p.blockhash === null || isPublicKey(p.blockhash)) ||
    !STATES.includes(p.state as PendingState) ||
    !(p.signature === null || (typeof p.signature === "string" && SIG.test(p.signature))) ||
    !(
      p.lastValidBlockHeight === undefined ||
      p.lastValidBlockHeight === null ||
      height(p.lastValidBlockHeight)
    ) ||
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
    recordId: p.recordId ?? `legacy:${p.ticketId}:${p.createdAtMs}`,
    state: p.state as PendingState,
    signature: p.signature,
    summary: {
      symbol: s.symbol,
      side: s.side,
      baseUnits: s.baseUnits,
      worstPriceUsd: s.worstPriceUsd,
      maxSlippageBps: s.maxSlippageBps,
    },
    lastValidBlockHeight: p.lastValidBlockHeight ?? null,
    blockhash: p.blockhash ?? null,
    createdAtMs: p.createdAtMs,
    updatedAtMs: p.updatedAtMs,
  };
}

export const isResolved = (p: Pick<PendingOrder, "state">): boolean =>
  p.state === "confirmed" || p.state === "failed";

/** True while `p` must block a new order for its wallet. */
export const blocksNewOrder = (p: PendingOrder | null): boolean => p !== null && !isResolved(p);

/** What /api/tx-status reported: block height read first, then the signature lookup. */
export interface ChainCheck {
  status: "pending" | "processed" | "confirmed" | "finalized" | "failed" | null;
  /** Signature known to the cluster (full history); null when no signature was looked up. */
  found: boolean | null;
  /** Finalized block height. */
  blockHeight: number;
  /**
   * isBlockhashValid(record blockhash, confirmed), read after the height and before the signature
   * lookup; null when not asked or not answered. "confirmed", not "finalized": a recent hash that
   * is not finalized yet must read as still valid.
   */
  blockhashValid: boolean | null;
}

/**
 * Strict parse of a server-supplied lastValidBlockHeight: a decimal integer string or a number,
 * safe and > 0. Anything else (0, "", null, "0x10", "1e3", " 5") is null and the ticket is refused.
 */
export function parseLastValidBlockHeight(x: unknown): number | null {
  let n: number;
  if (typeof x === "number") n = x;
  else if (typeof x === "string" && /^[1-9][0-9]{0,15}$/.test(x)) n = Number(x);
  else return null;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Upper bound on how far ahead of the current block height a fresh ticket's lastValidBlockHeight
 * may be. A Solana blockhash is valid for about 150 blocks; 300 leaves margin for RPC lag.
 */
export const MAX_BLOCKHASH_LIFETIME_BLOCKS = 300;

/**
 * Bound a server-claimed lastValidBlockHeight (already parsed) by the chain's current confirmed
 * block height, read independently via /api/tx-status: accept only 0 < claimed − current ≤
 * {@link MAX_BLOCKHASH_LIFETIME_BLOCKS}, else null and the ticket is refused. Stops a server from
 * claiming a height that is already past ("1") so the pending order could be dismissed while the
 * transaction can still land, or one so far ahead that the order could never be dismissed.
 */
export function verifyLastValidBlockHeight(claimed: number | null, currentHeight: unknown): number | null {
  if (claimed === null || !height(currentHeight)) return null;
  const ahead = claimed - currentHeight;
  return ahead > 0 && ahead <= MAX_BLOCKHASH_LIFETIME_BLOCKS ? claimed : null;
}

/**
 * Why `p` may not be dismissed yet, or null when it may: it is resolved, or all of these hold —
 * the finalized block height is past its (verified) lastValidBlockHeight, the chain reports its
 * blockhash as no longer valid at "confirmed" commitment, and its signature was not found after both were read (or it never got a
 * signature: the wallet never answered, so there is nothing to look up).
 *
 * Residual trust: the height, the blockhash validity and the signature lookup all come from one
 * Solana RPC endpoint via /api/tx-status. A lying or broken RPC (or server) could still report an
 * order as unable to land. Requiring three independent facts narrows that, it does not remove it.
 * The bound on the claimed lastValidBlockHeight reads its reference height from the same RPC too.
 */
export function dismissBlocker(p: PendingOrder, chain: ChainCheck | null): string | null {
  if (isResolved(p)) return null;
  if (p.lastValidBlockHeight === null || p.lastValidBlockHeight <= 0 || p.blockhash === null) {
    return "Its expiry block is unknown, so it may still land. Check it in the explorer or your wallet.";
  }
  if (!chain || !height(chain.blockHeight)) return "Could not read the chain. Try again.";
  if (chain.blockHeight <= p.lastValidBlockHeight) {
    return `It can still land until block ${p.lastValidBlockHeight} (now ${chain.blockHeight}).`;
  }
  if (chain.blockhashValid !== false) {
    return "The chain still accepts its blockhash, so it may still land. Try again shortly.";
  }
  if (p.signature !== null && chain.found !== false) {
    return "The transaction is on-chain; wait for it to settle.";
  }
  return null;
}

export const canDismiss = (p: PendingOrder, chain: ChainCheck | null): boolean =>
  dismissBlocker(p, chain) === null;

/** Identity and expiry of the transaction behind a new record (one wallet prompt). */
export interface PendingTx {
  recordId: string;
  blockhash: string | null;
  lastValidBlockHeight: number | null;
}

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
  tx: PendingTx = { recordId: `${t.id}:${nowMs}`, blockhash: null, lastValidBlockHeight: null },
): PendingOrder | null | undefined {
  const same = prev !== null && prev.ticketId === t.id;
  // A new wallet prompt is a new transaction: its own summary and expiry block.
  const keep = same && t.state !== "awaiting-signature";
  const base = (state: PendingState): PendingOrder => ({
    v: 1,
    wallet,
    ticketId: t.id,
    recordId: keep ? prev.recordId : tx.recordId,
    state,
    signature: t.signature ?? (same ? prev.signature : null),
    summary: keep ? prev.summary : summary,
    lastValidBlockHeight: keep ? prev.lastValidBlockHeight : tx.lastValidBlockHeight,
    blockhash: keep ? prev.blockhash : tx.blockhash,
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

/**
 * Write `p` and read it back. False when storage refused the write (quota, private mode, blocked):
 * the caller must not open a wallet prompt then.
 */
export function savePending(storage: KeyValueStorage, p: PendingOrder): boolean {
  const raw = JSON.stringify(p);
  try {
    storage.setItem(pendingKey(p.wallet), raw);
    return storage.getItem(pendingKey(p.wallet)) === raw;
  } catch {
    return false;
  }
}

export function clearPending(storage: KeyValueStorage, wallet: string): void {
  try {
    storage.removeItem(pendingKey(wallet));
  } catch {
    // ignore
  }
}

/**
 * Take the wallet's pending slot for `next` (an "awaiting-signature" record): re-read storage, refuse
 * if an unresolved order holds it, then write and read back. Call inside {@link withOrderLock}.
 */
export function acquireOrderSlot(storage: KeyValueStorage, next: PendingOrder): "ok" | "pending" | "storage" {
  if (blocksNewOrder(loadPending(storage, next.wallet))) return "pending";
  return savePending(storage, next) ? "ok" : "storage";
}

/** The part of the Web Locks API used here (navigator.locks), so tests can pass a fake. */
export interface LockManagerLike {
  request<T>(
    name: string,
    options: { mode: "exclusive"; ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<T>,
  ): Promise<T>;
}

export const orderLockName = (wallet: string) => `edge-desk-order:${wallet}`;

/**
 * Run `fn` holding the wallet's exclusive order lock, across tabs of this origin. "no-locks" when
 * the browser has no Web Locks API (fail closed: no order), "busy" when another tab holds it.
 */
export async function withOrderLock<T>(
  locks: LockManagerLike | undefined | null,
  wallet: string,
  fn: () => Promise<T>,
): Promise<{ kind: "ok"; value: T } | { kind: "no-locks" } | { kind: "busy" }> {
  if (!locks || typeof locks.request !== "function") return { kind: "no-locks" };
  return locks.request(orderLockName(wallet), { mode: "exclusive", ifAvailable: true }, async (lock) =>
    lock ? { kind: "ok" as const, value: await fn() } : { kind: "busy" as const },
  );
}

/**
 * Change the wallet's record inside its exclusive order lock (waiting for it), but only while the
 * stored record still has `recordId`: re-read inside the lock, and on a mismatch (replaced by a
 * new order, cleared) change nothing — "changed". `fn` returns the new record (same recordId),
 * `null` to clear it, or `undefined` to leave it, plus a result. `heldHere`: this tab already holds
 * the lock (the sign flow), so run now; JS runs it without interleaving inside this tab and other
 * tabs are locked out.
 */
export async function updatePendingLocked<T>(
  locks: LockManagerLike | undefined | null,
  storage: KeyValueStorage,
  wallet: string,
  recordId: string,
  fn: (cur: PendingOrder) => { next: PendingOrder | null | undefined; result: T },
  heldHere = false,
): Promise<{ kind: "ok"; value: T; saved: boolean } | { kind: "changed" } | { kind: "no-locks" }> {
  const apply = () => {
    const cur = loadPending(storage, wallet);
    if (!cur || cur.recordId !== recordId) return { kind: "changed" as const };
    const { next, result } = fn(cur);
    let saved = true;
    if (next === null) clearPending(storage, wallet);
    else if (next !== undefined) {
      // Never turn this record into another one from here; only a new order (the slot) does that.
      if (next.recordId !== recordId || next.wallet !== wallet) return { kind: "changed" as const };
      saved = savePending(storage, next);
    }
    return { kind: "ok" as const, value: result, saved };
  };
  if (heldHere) return apply();
  if (!locks || typeof locks.request !== "function") return { kind: "no-locks" };
  return locks.request(orderLockName(wallet), { mode: "exclusive" }, async () => apply());
}

/**
 * The dismiss flow: read the record, ask the chain (unless it is resolved), then inside the lock
 * re-read it, require the same record and signature, apply the status and clear it only if
 * {@link dismissBlocker} allows. Returns why not, or null when cleared (or nothing to clear).
 */
export async function dismissWithLock(deps: {
  locks: LockManagerLike | undefined | null;
  storage: KeyValueStorage;
  wallet: string;
  check: (p: PendingOrder) => Promise<ChainCheck | null>;
  now: () => number;
  /** Asked when the change runs (after the chain check): does this tab hold the lock then? */
  heldHere?: () => boolean;
}): Promise<string | null> {
  const first = loadPending(deps.storage, deps.wallet);
  if (!first) return null;
  const chain = isResolved(first) ? null : await deps.check(first);
  const r = await updatePendingLocked(
    deps.locks,
    deps.storage,
    deps.wallet,
    first.recordId,
    (cur) => {
      // The chain answer is about the first read's signature and blockhash.
      if (cur.signature !== first.signature || cur.blockhash !== first.blockhash) {
        return { next: undefined, result: "The pending order changed; try again." };
      }
      let next = cur;
      if (chain && cur.signature) next = resolveWithStatus(cur, chain.status, deps.now());
      const blocker = dismissBlocker(next, chain);
      if (blocker === null) return { next: null, result: null };
      return { next: next !== cur ? next : undefined, result: blocker };
    },
    deps.heldHere?.() ?? false,
  );
  if (r.kind === "no-locks") return "This browser cannot lock orders across tabs (Web Locks API).";
  if (r.kind === "changed") {
    return loadPending(deps.storage, deps.wallet) ? "The pending order changed; try again." : null;
  }
  return r.value;
}

/** Dismiss if allowed (see {@link dismissBlocker}); returns whether the record was cleared. */
export function dismissPending(storage: KeyValueStorage, p: PendingOrder, chain: ChainCheck | null): boolean {
  if (!canDismiss(p, chain)) return false;
  clearPending(storage, p.wallet);
  return true;
}
