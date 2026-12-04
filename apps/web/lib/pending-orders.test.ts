import { describe, expect, it } from "vitest";
import {
  acquireOrderSlot,
  blocksNewOrder,
  type ChainCheck,
  canDismiss,
  dismissBlocker,
  dismissPending,
  dismissWithLock,
  type KeyValueStorage,
  type LockManagerLike,
  loadPending,
  MAX_BLOCKHASH_LIFETIME_BLOCKS,
  PENDING_EXPIRE_MS,
  type PendingOrder,
  parseLastValidBlockHeight,
  pendingFromTicket,
  pendingKey,
  resolveWithStatus,
  savePending,
  updatePendingLocked,
  verifyLastValidBlockHeight,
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
const HASH = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";
const TX = { recordId: "r1", blockhash: HASH, lastValidBlockHeight: LVBH };
const chain = (
  blockHeight: number,
  found: boolean | null = false,
  blockhashValid: boolean | null = false,
): ChainCheck => ({
  status: found ? "processed" : found === null ? null : "pending",
  found,
  blockHeight,
  blockhashValid,
});

/** Run a ticket through states, mirroring each into the record as the drawer does. */
function run(...steps: [string, string | null][]): PendingOrder | null {
  let p: PendingOrder | null = null;
  steps.forEach(([state, sig], i) => {
    const next = pendingFromTicket(p, tk(state, sig), W, S, T0 + i * 1000, TX);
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
        "blockhash",
        "recordId",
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
    const { lastValidBlockHeight: _, recordId: __, blockhash: ___, ...old } = p;
    store.m.set(pendingKey(W), JSON.stringify(old));
    const legacy = loadPending(store, W) as PendingOrder;
    expect(legacy).toMatchObject({ lastValidBlockHeight: null, blockhash: null, state: "sent" });
    expect(legacy.recordId).toBe(`legacy:t1:${T0}`);
    expect(canDismiss({ ...legacy, lastValidBlockHeight: LVBH }, chain(LVBH + 1, false))).toBe(false);
  });
});

describe("taking the pending slot (fail closed)", () => {
  const fresh = () => pendingFromTicket(null, tk("awaiting-signature"), W, S, T0, TX) as PendingOrder;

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
      { ...TX, recordId: "r2" },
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
          { ...TX, recordId: id },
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

describe("expiry checks against an untrusted server", () => {
  it("parses lastValidBlockHeight strictly and refuses anything malformed", () => {
    expect(parseLastValidBlockHeight("123456789")).toBe(123_456_789);
    expect(parseLastValidBlockHeight(42)).toBe(42);
    for (const bad of [
      "0",
      0,
      "",
      null,
      undefined,
      " 5",
      "5 ",
      "0x10",
      "1e3",
      "-1",
      -1,
      "01",
      1.5,
      "1.5",
      NaN,
      "9".repeat(17),
      Number.MAX_SAFE_INTEGER + 1,
      {},
      [],
    ]) {
      expect(parseLastValidBlockHeight(bad)).toBeNull();
    }
  });

  it("blocks a dismissal while the chain still reports the blockhash valid", () => {
    const sent = run(["awaiting-signature", null], ["sent", SIG]) as PendingOrder;
    const unsigned = run(["awaiting-signature", null], ["unknown", null]) as PendingOrder;
    for (const p of [sent, unsigned]) {
      expect(canDismiss(p, chain(LVBH + 50, false, true))).toBe(false);
      expect(canDismiss(p, chain(LVBH + 50, false, null))).toBe(false);
      expect(canDismiss(p, chain(LVBH + 50, false, false))).toBe(true);
      // Blockhash expired but the height is not past lastValidBlockHeight: still blocked.
      expect(canDismiss(p, chain(LVBH, false, false))).toBe(false);
      expect(canDismiss({ ...p, blockhash: null }, chain(LVBH + 50, false, false))).toBe(false);
      expect(canDismiss({ ...p, lastValidBlockHeight: 0 }, chain(LVBH + 50, false, false))).toBe(false);
    }
  });

  it("bounds a claimed lastValidBlockHeight by the current confirmed height", () => {
    const now = 300_000_000;
    // A server claiming "1" (already past) with a fresh blockhash: refused before signing.
    expect(verifyLastValidBlockHeight(parseLastValidBlockHeight("1"), now)).toBeNull();
    expect(verifyLastValidBlockHeight(now, now)).toBeNull();
    expect(verifyLastValidBlockHeight(now - 1, now)).toBeNull();
    expect(verifyLastValidBlockHeight(now + 1, now)).toBe(now + 1);
    expect(verifyLastValidBlockHeight(now + 150, now)).toBe(now + 150);
    expect(verifyLastValidBlockHeight(now + MAX_BLOCKHASH_LIFETIME_BLOCKS, now)).toBe(now + 300);
    // Too far ahead: the order could never be dismissed.
    expect(verifyLastValidBlockHeight(now + MAX_BLOCKHASH_LIFETIME_BLOCKS + 1, now)).toBeNull();
    // No claim, or the chain could not be read: refused (fail closed).
    for (const h of [null, undefined, -1, 1.5, "300000000", Number.NaN]) {
      expect(verifyLastValidBlockHeight(now + 10, h)).toBeNull();
    }
    expect(verifyLastValidBlockHeight(null, now)).toBeNull();
  });

  it("dismisses only when blockhash invalid (confirmed), finalized height past and signature not found", () => {
    const sent = run(["awaiting-signature", null], ["sent", SIG]) as PendingOrder;
    // A recent hash not yet finalized reads valid at "confirmed": blocked even past the height.
    expect(dismissBlocker(sent, chain(LVBH + 1, false, true))).toMatch(/still accepts its blockhash/);
    // Height not past: blocked even with an expired hash.
    expect(dismissBlocker(sent, chain(LVBH, false, false))).toMatch(/can still land until block/);
    // Signature found (or not answered): blocked.
    expect(dismissBlocker(sent, chain(LVBH + 1, true, false))).toMatch(/on-chain/);
    expect(dismissBlocker(sent, chain(LVBH + 1, null, false))).toMatch(/on-chain/);
    // All three: allowed.
    expect(dismissBlocker(sent, chain(LVBH + 1, false, false))).toBeNull();
  });
});

describe("record changes under the wallet lock", () => {
  /** A Web Locks fake that queues waiting requests (FIFO) and answers ifAvailable with null. */
  const queuedLocks = (): LockManagerLike => {
    const tails = new Map<string, Promise<unknown>>();
    const held = new Set<string>();
    return {
      async request(name, opts, cb) {
        if (opts.ifAvailable && held.has(name)) return cb(null);
        const prev = tails.get(name) ?? Promise.resolve();
        let release: () => void = () => undefined;
        const mine = new Promise<void>((r) => {
          release = r;
        });
        tails.set(
          name,
          prev.then(() => mine),
        );
        await prev;
        held.add(name);
        try {
          return await cb({ name });
        } finally {
          held.delete(name);
          release();
        }
      },
    };
  };
  const confirmedOld = () => {
    const p = run(["awaiting-signature", null], ["sent", SIG]) as PendingOrder;
    return resolveWithStatus(p, "finalized", T0 + 5_000);
  };
  const newOrder = () =>
    pendingFromTicket(null, { id: "t2", state: "awaiting-signature", signature: null } as never, W, S, T0, {
      ...TX,
      recordId: "r2",
    }) as PendingOrder;

  it("a dismiss interleaved with a replace keeps the new record", async () => {
    const locks = queuedLocks();
    const store = mem();
    savePending(store, confirmedOld());
    let openWallet: () => void = () => undefined;
    const walletAnswered = new Promise<void>((r) => {
      openWallet = r;
    });
    // Tab A takes the lock and replaces the resolved record with a new order; wallet prompt open.
    const tabA = withOrderLock(locks, W, async () => {
      const slot = acquireOrderSlot(store, newOrder());
      await walletAnswered;
      return slot;
    });
    // Tab B read the old resolved record, then waits for the lock and must not delete A's record.
    const tabB = dismissWithLock({
      locks,
      storage: store,
      wallet: W,
      check: async () => null,
      now: () => T0,
    });
    openWallet();
    expect(await tabA).toEqual({ kind: "ok", value: "ok" });
    expect(await tabB).toBe("The pending order changed; try again.");
    expect(loadPending(store, W)).toMatchObject({ recordId: "r2", ticketId: "t2" });
  });

  it("a dismiss whose chain check spans a replace does not clear the new record", async () => {
    const locks = queuedLocks();
    const store = mem();
    savePending(store, confirmedOld());
    const unsigned = run(["awaiting-signature", null], ["unknown", null]) as PendingOrder;
    savePending(store, unsigned);
    const r = await dismissWithLock({
      locks,
      storage: store,
      wallet: W,
      // While B waits on the network, the record is resolved and replaced by tab A.
      check: async () => {
        savePending(store, { ...unsigned, state: "failed" });
        await withOrderLock(locks, W, async () => acquireOrderSlot(store, newOrder()));
        return chain(LVBH + 1, false, false);
      },
      now: () => T0,
    });
    expect(r).toBe("The pending order changed; try again.");
    expect(loadPending(store, W)?.recordId).toBe("r2");
  });

  it("updates only the record it names, and dismisses under the lock when allowed", async () => {
    const locks = queuedLocks();
    const store = mem();
    savePending(store, newOrder());
    const stale = await updatePendingLocked(locks, store, W, "r1", () => ({ next: null, result: 1 }));
    expect(stale).toEqual({ kind: "changed" });
    expect(loadPending(store, W)?.recordId).toBe("r2");
    expect(await updatePendingLocked(undefined, store, W, "r2", () => ({ next: null, result: 1 }))).toEqual({
      kind: "no-locks",
    });
    // An unknown order: blocked while the blockhash is valid, cleared once it is not.
    const unsigned = run(["awaiting-signature", null], ["unknown", null]) as PendingOrder;
    savePending(store, unsigned);
    const dismiss = (valid: boolean) =>
      dismissWithLock({
        locks,
        storage: store,
        wallet: W,
        check: async () => chain(LVBH + 1, null, valid),
        now: () => T0,
      });
    expect(await dismiss(true)).toMatch(/still accepts its blockhash/);
    expect(loadPending(store, W)).toEqual(unsigned);
    expect(await dismiss(false)).toBeNull();
    expect(loadPending(store, W)).toBeNull();
  });
});
