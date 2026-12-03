"use client";
import { useCallback, useSyncExternalStore } from "react";
import {
  acquireOrderSlot,
  type ChainCheck,
  clearPending,
  dismissBlocker,
  type KeyValueStorage,
  type LockManagerLike,
  loadPending,
  type PendingOrder,
  pendingKey,
  resolveWithStatus,
  savePending,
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

/** Mirror a record (or clear it); returns false when storage refused the write. */
export function writePendingOrder(p: PendingOrder | null, wallet: string): boolean {
  let ok = true;
  if (p) ok = savePending(storage(), p);
  else clearPending(storage(), wallet);
  emit();
  return ok;
}

/** Take the wallet's pending slot (see acquireOrderSlot); call inside {@link withWalletOrderLock}. */
export function acquirePendingSlot(next: PendingOrder): "ok" | "pending" | "storage" {
  const r = acquireOrderSlot(storage(), next);
  emit();
  return r;
}

/** Hold the wallet's exclusive cross-tab order lock (navigator.locks) while `fn` runs. */
export function withWalletOrderLock<T>(wallet: string, fn: () => Promise<T>) {
  const locks =
    typeof navigator !== "undefined"
      ? (navigator.locks as unknown as LockManagerLike | undefined)
      : undefined;
  return withOrderLock(locks, wallet, fn);
}

/** /api/tx-status for a pending order: block height, and the signature's status when it has one. */
export async function fetchChainCheck(signature: string | null): Promise<ChainCheck | null> {
  try {
    const q = signature ? `?signature=${encodeURIComponent(signature)}` : "";
    const res = await fetch(`/api/tx-status${q}`, { cache: "no-store" });
    if (!res.ok) return null;
    const b = (await res.json()) as Partial<ChainCheck>;
    if (typeof b.blockHeight !== "number") return null;
    return {
      status: b.status ?? null,
      found: typeof b.found === "boolean" ? b.found : null,
      blockHeight: b.blockHeight,
    };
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
    const first = loadPending(storage(), wallet);
    if (!first) return null;
    const chain =
      first.state === "confirmed" || first.state === "failed" ? null : await fetchChainCheck(first.signature);
    // Re-read after the network call: another tab may have changed it.
    let cur = loadPending(storage(), wallet);
    if (!cur) return null;
    if (cur.ticketId !== first.ticketId || cur.signature !== first.signature) {
      return "The pending order changed; try again.";
    }
    if (chain && cur.signature) {
      const next = resolveWithStatus(cur, chain.status, Date.now());
      if (next !== cur) {
        savePending(storage(), next);
        cur = next;
      }
    }
    const blocker = dismissBlocker(cur, chain);
    if (blocker === null) clearPending(storage(), wallet);
    emit();
    return blocker;
  }, [wallet]);
  return { pending, dismiss };
}
