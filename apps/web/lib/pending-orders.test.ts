import { describe, expect, it } from "vitest";
import {
  acquireOrderSlot,
  blocksNewOrder,
  type ChainCheck,
  canDismiss,
  dismissPending,
  type KeyValueStorage,
  type LockManagerLike,
  loadPending,
  PENDING_EXPIRE_MS,
  type PendingOrder,
  pendingFromTicket,
  pendingKey,
  resolveWithStatus,
  savePending,
  withOrderLock,
} from "./pending-orders";

const W = "BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9";
const OTHER = "BdHBxJjFrR8Ra6wQfp3P5VyinXm7u2EcJ1CRwtN38BBA";
const SIG = "5".repeat(88);
const T0 = Date.parse("2026-12-03T00:00:00Z");
const S = {
  symbol: "SOL",
  side: "short" as const,
  baseUnits: 0.01,
  worstPriceUsd: 69.65,
  maxSlippageBps: 50,
};

const mem = (): KeyValueStorage & { m: Map<string, string> } => {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
};
const tk = (state: string, signature: string | null = null) =>
  ({ id: "t1", state, signature }) as Parameters<typeof pendingFromTicket>[1];

const LVBH = 1_000;
const chain = (blockHeight: number, found: boolean | null = false): ChainCheck => ({
  status: found ? "processed" : found === null ? null : "pending",
  found,
  blockHeight,
});

/** Run a ticket through states, mirroring each into the record as the drawer does. */
function run(...steps: [string, string | null][]): PendingOrder | null {
  let p: PendingOrder | null = null;
  steps.forEach(([state, sig], i) => {
    const next = pendingFromTicket(p, tk(state, sig), W, S, T0 + i * 1000, LVBH);
    if (next !== undefined) p = next;
  });
  return p;
}

describe("pending orders", () => {
  it("holds a sent order and blocks new ones until tx-status resolves it", () => {
    const p = run(["awaiting-signature", null], ["sent", SIG]) as PendingOrder;
    expect(p).toMatchObject({ state: "sent", signature: SIG, wallet: W, createdAtMs: T0 });
    expect(blocksNewOrder(p)).toBe(true);
    expect(canDismiss(p, chain(LVBH - 1))).toBe(false);
    expect(resolveWithStatus(p, "processed", T0 + 5_000)).toBe(p);
    expect(resolveWithStatus(p, null, T0 + 5_000)).toBe(p);
    const done = resolveWithStatus(p, "finalized", T0 + 6_000);
    expect(done.state).toBe("confirmed");
    expect(blocksNewOrder(done)).toBe(false);
    expect(canDismiss(done, null)).toBe(true);
    expect(resolveWithStatus(p, "failed", T0 + 6_000).state).toBe("failed");
  });

  it("keeps an unknown outcome blocking until the chain is past its expiry block", () => {
    const p = run(["awaiting-signature", null], ["unknown", null]) as PendingOrder;
    expect(p).toMatchObject({ state: "unknown", lastValidBlockHeight: LVBH });
    expect(blocksNewOrder(p)).toBe(true);
    const store = mem();
    savePending(store, p);
    // Wall-clock time alone never allows it; the block height must be past lastValidBlockHeight.
    expect(dismissPending(store, p, null)).toBe(false);
    expect(dismissPending(store, p, chain(LVBH))).toBe(false);
    expect(loadPending(store, W)).toEqual(p);
    expect(dismissPending(store, p, chain(LVBH + 1, null))).toBe(true);
    expect(loadPending(store, W)).toBeNull();
  });

  it("dismisses a sent order only when the height is past expiry and the signature is not found", () => {
    const p = run(["awaiting-signature", null], ["sent", SIG]) as PendingOrder;
    expect(canDismiss(p, chain(LVBH + 5, true))).toBe(false);
    expect(canDismiss(p, chain(LVBH + 5, null))).toBe(false);
    expect(canDismiss(p, chain(LVBH, false))).toBe(false);
    expect(canDismiss(p, chain(LVBH + 1, false))).toBe(true);
    // Unknown expiry block: no dismissal until the status resolves it.
    const unknownExpiry = { ...p, lastValidBlockHeight: null };
    expect(canDismiss(unknownExpiry, chain(10 ** 9, false))).toBe(false);
    expect(canDismiss(resolveWithStatus(unknownExpiry, "finalized", T0), null)).toBe(true);
    expect(canDismiss(resolveWithStatus(unknownExpiry, "failed", T0), null)).toBe(true);
  });

  it("an unanswered sent order turns unknown after the expiry window", () => {
    const p = run(["awaiting-signature", null], ["sent", SIG]) as PendingOrder;
    expect(resolveWithStatus(p, "pending", T0 + PENDING_EXPIRE_MS).state).toBe("unknown");
    // Labelled unknown, still not dismissable on time alone.
    expect(canDismiss(resolveWithStatus(p, "pending", T0 + PENDING_EXPIRE_MS), null)).toBe(false);
  });

  it("clears when nothing was sent: rejected, or refused before the wallet was asked", () => {
    expect(run(["awaiting-signature", null], ["rejected", null])).toBeNull();
    expect(run(["awaiting-signature", null], ["rejected", null], ["quoted", null])).toBeNull();
    expect(run(["awaiting-signature", null], ["quoted", null])).toBeNull();
    expect(run(["awaiting-signature", null], ["failed", null])).toBeNull();
  });

  it("a sent order that fails on-chain is resolved, not cleared", () => {
    const p = run(["awaiting-signature", null], ["sent", SIG], ["failed", null]) as PendingOrder;
    expect(p).toMatchObject({ state: "failed", signature: SIG });
    expect(blocksNewOrder(p)).toBe(false);
  });

  it("an unknown order stays held when the ticket is re-quoted after the state-machine hold", () => {
    const p = run(["awaiting-signature", null], ["unknown", null], ["quoted", null]) as PendingOrder;
    expect(p.state).toBe("unknown");
    expect(blocksNewOrder(p)).toBe(true);
  });

  it("never replaces another ticket's record except when a new order starts", () => {
    const p = run(["awaiting-signature", null], ["sent", SIG]) as PendingOrder;
    const other = { id: "t2", state: "sent", signature: SIG } as Parameters<typeof pendingFromTicket>[1];
    expect(pendingFromTicket(p, other, W, S, T0)).toBeUndefined();
  });

  it("persists per wallet, only public fields, and drops anything malformed", () => {
    const store = mem();
    const p = run(["awaiting-signature", null], ["sent", SIG]) as PendingOrder;
    savePending(store, p);
    expect(loadPending(store, W)).toEqual(p);
    expect(loadPending(store, OTHER)).toBeNull();
    const raw = store.m.get(pendingKey(W)) as string;
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(
      [
        "createdAtMs",
        "lastValidBlockHeight",
        "signature",
        "state",
        "summary",
        "ticketId",
        "updatedAtMs",
        "v",
        "wallet",
      ].sort(),
    );
    // A record stored under one wallet's key but naming another is ignored.
    store.m.set(pendingKey(OTHER), raw);
    expect(loadPending(store, OTHER)).toBeNull();
    store.m.set(pendingKey(W), "{not json");
    expect(loadPending(store, W)).toBeNull();
    store.m.set(pendingKey(W), JSON.stringify({ ...p, state: "bogus" }));
    expect(loadPending(store, W)).toBeNull();
    store.m.set(pendingKey(W), JSON.stringify({ ...p, signature: "not base58!" }));
    expect(loadPending(store, W)).toBeNull();
    const throwing: KeyValueStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => undefined,
    };
    expect(loadPending(throwing, W)).toBeNull();
    expect(savePending(throwing, p)).toBe(false);
    // An older record without lastValidBlockHeight still blocks, with an unknown expiry block.
    const { lastValidBlockHeight: _, ...old } = p;
    store.m.set(pendingKey(W), JSON.stringify(old));
    expect(loadPending(store, W)).toMatchObject({ lastValidBlockHeight: null, state: "sent" });
  });
});

describe("taking the pending slot (fail closed)", () => {
  const fresh = () => pendingFromTicket(null, tk("awaiting-signature"), W, S, T0, LVBH) as PendingOrder;

  it("refuses when storage throws or does not keep the write", () => {
    const throwing: KeyValueStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => undefined,
    };
    expect(acquireOrderSlot(throwing, fresh())).toBe("storage");
    const forgetful: KeyValueStorage = {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    };
    expect(acquireOrderSlot(forgetful, fresh())).toBe("storage");
  });

  it("refuses while an unresolved order holds the wallet, re-reading storage", () => {
    const store = mem();
    expect(acquireOrderSlot(store, fresh())).toBe("ok");
    const other = pendingFromTicket(
      null,
      { id: "t2", state: "awaiting-signature", signature: null } as never,
      W,
      S,
      T0,
      LVBH,
    );
    expect(acquireOrderSlot(store, other as PendingOrder)).toBe("pending");
  });

  /** A Web Locks fake: one holder per name; ifAvailable gets null while held. */
  const fakeLocks = (): LockManagerLike => {
    const held = new Set<string>();
    return {
      async request(name, _opts, cb) {
        if (held.has(name)) return cb(null);
        held.add(name);
        try {
          return await cb({ name });
        } finally {
          held.delete(name);
        }
      },
    };
  };

  it("refuses to run without the Web Locks API", async () => {
    let ran = false;
    const r = await withOrderLock(undefined, W, async () => {
      ran = true;
    });
    expect(r).toEqual({ kind: "no-locks" });
    expect(ran).toBe(false);
    expect(await withOrderLock({} as LockManagerLike, W, async () => 1)).toEqual({ kind: "no-locks" });
  });

  it("lets only one of two concurrent tabs take the slot", async () => {
    const locks = fakeLocks();
    const store = mem();
    let release: () => void = () => undefined;
    const walletOpen = new Promise<void>((r) => {
      release = r;
    });
    const tab = (id: string) =>
      withOrderLock(locks, W, async () => {
        const rec = pendingFromTicket(
          null,
          { id, state: "awaiting-signature", signature: null } as never,
          W,
          S,
          T0,
          LVBH,
        );
        const slot = acquireOrderSlot(store, rec as PendingOrder);
        if (slot === "ok") await walletOpen; // the wallet prompt is open while the lock is held
        return slot;
      });
    const a = tab("a");
    const b = tab("b");
    release();
    const results = [await a, await b];
    expect(results).toEqual([{ kind: "ok", value: "ok" }, { kind: "busy" }]);
    // After the first finished, a third attempt gets the lock but the stored record still blocks.
    expect(await tab("c")).toEqual({ kind: "ok", value: "pending" });
    expect(loadPending(store, W)?.ticketId).toBe("a");
  });
});
