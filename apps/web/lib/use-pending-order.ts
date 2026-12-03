"use client";
import { useCallback, useSyncExternalStore } from "react";
import {
  clearPending,
  dismissPending,
  type KeyValueStorage,
  loadPending,
  type PendingOrder,
  pendingKey,
  savePending,
} from "./pending-orders";

/**
 * React access to the per-wallet pending order in localStorage (see pending-orders.ts). Lives
 * outside the ticket drawer, so closing or reopening it, or reloading the page, keeps the hold.
 * Same-tab writes notify through a module emitter; other tabs through the "storage" event.
 */

const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

/** In-memory fallback when localStorage is unavailable; the hold still applies to this page. */
const memory = new Map<string, string>();
const memoryStorage: KeyValueStorage = {
  getItem: (k) => memory.get(k) ?? null,
  setItem: (k, v) => void memory.set(k, v),
  removeItem: (k) => void memory.delete(k),
};

function storage(): KeyValueStorage {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
  } catch {
    // Blocked storage (privacy settings): fall through.
  }
  return memoryStorage;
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

export function writePendingOrder(p: PendingOrder | null, wallet: string): void {
  if (p) savePending(storage(), p);
  else clearPending(storage(), wallet);
  emit();
}

export function usePendingOrder(wallet: string | null): {
  pending: PendingOrder | null;
  dismiss: (nowMs: number) => boolean;
} {
  const pending = useSyncExternalStore(
    subscribe,
    () => snapshot(wallet),
    () => null,
  );
  const dismiss = useCallback(
    (nowMs: number) => {
      if (!wallet) return false;
      const cur = loadPending(storage(), wallet);
      if (!cur) return true;
      const ok = dismissPending(storage(), cur, nowMs);
      emit();
      return ok;
    },
    [wallet],
  );
  return { pending, dismiss };
}
