import { describe, expect, it } from "vitest";
import {
  blocksNewOrder,
  canDismiss,
  dismissPending,
  type KeyValueStorage,
  loadPending,
  PENDING_EXPIRE_MS,
  type PendingOrder,
  pendingFromTicket,
  pendingKey,
  resolveWithStatus,
  savePending,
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

/** Run a ticket through states, mirroring each into the record as the drawer does. */
function run(...steps: [string, string | null][]): PendingOrder | null {
  let p: PendingOrder | null = null;
  steps.forEach(([state, sig], i) => {
    const next = pendingFromTicket(p, tk(state, sig), W, S, T0 + i * 1000);
    if (next !== undefined) p = next;
  });
  return p;
}

describe("pending orders", () => {
  it("holds a sent order and blocks new ones until tx-status resolves it", () => {
    const p = run(["awaiting-signature", null], ["sent", SIG]) as PendingOrder;
    expect(p).toMatchObject({ state: "sent", signature: SIG, wallet: W, createdAtMs: T0 });
    expect(blocksNewOrder(p)).toBe(true);
    expect(canDismiss(p, T0 + 5_000)).toBe(false);
    expect(resolveWithStatus(p, "processed", T0 + 5_000)).toBe(p);
    expect(resolveWithStatus(p, null, T0 + 5_000)).toBe(p);
    const done = resolveWithStatus(p, "finalized", T0 + 6_000);
    expect(done.state).toBe("confirmed");
    expect(blocksNewOrder(done)).toBe(false);
    expect(canDismiss(done, T0 + 6_000)).toBe(true);
    expect(resolveWithStatus(p, "failed", T0 + 6_000).state).toBe("failed");
  });

  it("keeps an unknown outcome blocking until it is dismissed after expiry", () => {
    const p = run(["awaiting-signature", null], ["unknown", null]) as PendingOrder;
    expect(p.state).toBe("unknown");
    expect(blocksNewOrder(p)).toBe(true);
    const store = mem();
    savePending(store, p);
    expect(dismissPending(store, p, T0 + 10_000)).toBe(false);
    expect(loadPending(store, W)).toEqual(p);
    expect(dismissPending(store, p, T0 + PENDING_EXPIRE_MS)).toBe(true);
    expect(loadPending(store, W)).toBeNull();
  });

  it("an unanswered sent order turns unknown after the expiry window", () => {
    const p = run(["awaiting-signature", null], ["sent", SIG]) as PendingOrder;
    expect(resolveWithStatus(p, "pending", T0 + PENDING_EXPIRE_MS).state).toBe("unknown");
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
      ["createdAtMs", "signature", "state", "summary", "ticketId", "updatedAtMs", "v", "wallet"].sort(),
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
    expect(() => savePending(throwing, p)).not.toThrow();
  });
});
