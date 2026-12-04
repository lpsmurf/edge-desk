"use client";
import { useCallback, useSyncExternalStore } from "react";
import {
  acquireOrderSlot,
  type ChainCheck,
  dismissWithLock,
  type KeyValueStorage,
  type LockManagerLike,
  loadPending,
  type PendingOrder,
  pendingKey,
  updatePendingLocked,
  withOrderLock,
} from "./pending-orders";

/**
 * React access to the per-wallet pending order in localStorage (see pending-orders.ts). Lives
 * outside the ticket drawer, so closing or reopening it, or reloading the page, keeps the hold.
 * Same-tab writes notify through a module emitter; other tabs through the "storage" event.
 * No working localStorage: reads find nothing and writes fail, so no new order can start.
 */

const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

/**
 * No localStorage (blocked by privacy settings): a hold kept only in memory would not stop another
 * tab or survive a reload, so writes fail and the order is refused (fail closed).
 */
const unavailable: KeyValueStorage = {
  getItem: () => null,
  setItem: () => {
    throw new Error("localStorage unavailable");
  },
  removeItem: () => undefined,
};

function storage(): KeyValueStorage {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
  } catch {
    // Blocked storage (privacy settings): fall through.
  }
  return unavailable;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key.startsWith(pendingKey(""))) cb();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(cb);
    window.removeEventListener("storage", onStorage);
  };
}

// useSyncExternalStore needs a stable snapshot: cache the parsed record per raw string.
let cache: { key: string; raw: string | null; value: PendingOrder | null } | null = null;
function snapshot(wallet: string | null): PendingOrder | null {
  if (!wallet) return null;
  const key = pendingKey(wallet);
  let raw: string | null;
  try {
    raw = storage().getItem(key);
  } catch {
    raw = null;
  }
  if (cache && cache.key === key && cache.raw === raw) return cache.value;
  cache = { key, raw, value: loadPending(storage(), wallet) };
  return cache.value;
}

/** Read the current record (outside React, e.g. inside an async sign flow). */
export const readPendingOrder = (wallet: string): PendingOrder | null => loadPending(storage(), wallet);

const locks = () =>
  typeof navigator !== "undefined" ? (navigator.locks as unknown as LockManagerLike | undefined) : undefined;

/** Wallets whose order lock this tab holds right now (inside {@link withWalletOrderLock}). */
const heldHere = new Set<string>();

/**
 * Change the wallet's record only if it is still record `recordId`, inside the wallet's order lock
 * (see updatePendingLocked). Returns false when nothing was written (changed, no locks, storage).
 */
export async function updatePendingOrder(
  wallet: string,
  recordId: string,
  fn: (cur: PendingOrder) => PendingOrder | null | undefined,
): Promise<boolean> {
  const r = await updatePendingLocked(
    locks(),
    storage(),
    wallet,
    recordId,
    (cur) => ({ next: fn(cur), result: null }),
    heldHere.has(wallet),
  );
  emit();
  return r.kind === "ok" && r.saved;
}

/** Take the wallet's pending slot (see acquireOrderSlot); call inside {@link withWalletOrderLock}. */
export function acquirePendingSlot(next: PendingOrder): "ok" | "pending" | "storage" {
  const r = acquireOrderSlot(storage(), next);
  emit();
  return r;
}

/** Hold the wallet's exclusive cross-tab order lock (navigator.locks) while `fn` runs. */
export function withWalletOrderLock<T>(wallet: string, fn: () => Promise<T>) {
  return withOrderLock(locks(), wallet, async () => {
    heldHere.add(wallet);
    try {
      return await fn();
    } finally {
      heldHere.delete(wallet);
    }
  });
}

/**
 * /api/tx-status for a pending order: block height, whether its blockhash is still valid, and the
 * signature's status when it has one. Anything malformed reads as "not answered" (null fields).
 */
export async function fetchChainCheck(
  p: Pick<PendingOrder, "signature" | "blockhash">,
): Promise<ChainCheck | null> {
  try {
    const q = new URLSearchParams();
    if (p.signature) q.set("signature", p.signature);
    if (p.blockhash) q.set("blockhash", p.blockhash);
    const qs = q.toString();
    const res = await fetch(`/api/tx-status${qs ? `?${qs}` : ""}`, { cache: "no-store" });
    if (!res.ok) return null;
    const b = (await res.json()) as Partial<ChainCheck>;
    if (typeof b.blockHeight !== "number" || !Number.isSafeInteger(b.blockHeight)) return null;
    return {
      status: b.status ?? null,
      found: typeof b.found === "boolean" ? b.found : null,
      blockHeight: b.blockHeight,
      blockhashValid: typeof b.blockhashValid === "boolean" ? b.blockhashValid : null,
    };
  } catch {
    return null;
  }
}

/**
 * The current confirmed block height from /api/tx-status, to bound a ticket's claimed
 * lastValidBlockHeight before signing (see verifyLastValidBlockHeight); null when not answered.
 */
export async function fetchConfirmedBlockHeight(): Promise<number | null> {
  try {
    const res = await fetch("/api/tx-status", { cache: "no-store" });
    if (!res.ok) return null;
    const b = (await res.json()) as { confirmedBlockHeight?: unknown };
    const h = b.confirmedBlockHeight;
    return typeof h === "number" && Number.isSafeInteger(h) && h >= 0 ? h : null;
  } catch {
    return null;
  }
}

export function usePendingOrder(wallet: string | null): {
  pending: PendingOrder | null;
  /** Check the chain, then clear the record if allowed; returns why not, or null when cleared. */
  dismiss: () => Promise<string | null>;
} {
  const pending = useSyncExternalStore(
    subscribe,
    () => snapshot(wallet),
    () => null,
  );
  const dismiss = useCallback(async () => {
    if (!wallet) return null;
    // Re-read, identity check and clear all happen inside the wallet's order lock.
    const r = await dismissWithLock({
      locks: locks(),
      storage: storage(),
      wallet,
      check: fetchChainCheck,
      now: Date.now,
      heldHere: () => heldHere.has(wallet),
    });
    emit();
    return r;
  }, [wallet]);
  return { pending, dismiss };
}
