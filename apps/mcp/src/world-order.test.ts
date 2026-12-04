import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type PhoenixReference, parseLedger } from "@edge-desk/core";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createHandlers,
  type ReferenceSource,
  WORLD_ORDER_INSTRUCTION,
  WORLD_PAYBOX_PRICE_WARNING,
  WORLD_TICKET_MAX_ENTRIES,
  WORLD_TICKET_RETAIN_AFTER_EXPIRY_MS,
  worldProtocolFeeFromEnv,
} from "./handlers.js";
import { createServer } from "./server.js";

const fx = (name: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../packages/venue-world/fixtures/mcp/${name}.json`, import.meta.url)),
      "utf8",
    ),
  );

const NOW_MS = 1796313710 * 1000;
const YES = "DfdoMGxg6G1prkPSErYzfZw2v2MMJpWVEvXhG6WjpUcF";
const NO = "9rXiXP7tyoCGRwU5bpRXur5LQNvqzJyvbV7PSqVvRxUt";
const world = (readAtMs = NOW_MS - 1000) => ({
  market: fx("WXBTC60M-26DEC031600-60.market"),
  orderbook: fx("WXBTC60M-26DEC031600-60.orderbook"),
  read_at: new Date(readAtMs).toISOString(),
});
const FEE_ENV = { EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0.01" };
const FILL = { filledContracts: 1, avgPrice: 0.58 };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "edge-world-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Spot 54300 puts fair NO at 0.79 against a 0.577 NO ask: edge-no, two whole contracts. */
function make(
  opts: { clock?: { now: number }; spot?: { usd: number }; env?: Record<string, string | undefined> } = {},
) {
  const clock = opts.clock ?? { now: NOW_MS };
  const spot = opts.spot ?? { usd: 54300 };
  const ref: ReferenceSource = async () =>
    ({
      spotUsd: spot.usd,
      sigmaAnnual: 0.6,
      readAtMs: clock.now - 1000,
      source: "fake Phoenix",
    }) as PhoenixReference;
  const h = createHandlers(
    async () => {
      throw new Error("no scan");
    },
    () => ({ calibration: join(dir, "calibration.jsonl"), paper: join(dir, "ledger.jsonl") }),
    undefined,
    undefined,
    ref,
    () => clock.now,
    opts.env ?? FEE_ENV,
  );
  return { h, clock, spot };
}

async function evaluated(m = make(), stakeUsd = 10) {
  const r = await m.h.evaluateWorldMarket({ ...world(m.clock.now - 1000), stakeUsd });
  if (!r.ok) throw new Error(r.reason);
  return { ...m, r };
}

async function prepared(m = make()) {
  const { r } = await evaluated(m);
  const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
  if (p.status !== "prepared") throw new Error(p.reason);
  return { ...m, p, r };
}

describe("fee config", () => {
  it("reads EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT; unset means unverified; invalid is ignored with a note", () => {
    expect(worldProtocolFeeFromEnv({})).toEqual({ fee: undefined, notes: [] });
    expect(worldProtocolFeeFromEnv(FEE_ENV).fee).toBe(0.01);
    expect(worldProtocolFeeFromEnv({ EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0" }).fee).toBe(0);
    for (const bad of ["0.2", "-1", "abc"]) {
      const r = worldProtocolFeeFromEnv({ EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: bad });
      expect(r.fee).toBeUndefined();
      expect(r.notes[0]).toMatch(/ignored/);
    }
  });

  it("passes the fee to evaluate so a stake is suggested", async () => {
    const { r } = await evaluated();
    expect(r.evaluation.verdict).toBe("edge-no");
    expect(r.evaluation.suggestedStakeUsd).toBeGreaterThan(0);
    expect(r.evaluation.sides.no?.fees.worldProtocol).toBe(0.01);
    const bad = await evaluated(make({ env: { EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "5" } }));
    expect(bad.r.notes.join(" ")).toMatch(/ignored/);
    expect(bad.r.evaluation.suggestedStakeUsd).toBe(0);
  });
});

describe("prepareWorldOrder", () => {
  it("returns a ticket, PayBox args without credential_id, and the instruction", async () => {
    const { p, r } = await prepared();
    if (p.status !== "prepared") throw new Error("unreachable");
    expect(p.ticket.evaluationId).toBe(r.evaluationId);
    expect(p.ticket.inputHash).toBe(r.inputHash);
    expect(p.ticket.side).toBe("no");
    expect(p.ticket.mint).toBe(NO);
    expect(p.ticket.sizeAtomicUsdc).toBe(String(Math.ceil(r.evaluation.suggestedStakeUsd * 1e6 - 1e-6)));
    expect(p.ticket.expiresAtMs - p.ticket.createdAtMs).toBe(120_000);
    expect(p.payboxTool).toBe("world_buy_outcome");
    expect(p.payboxArgs).toEqual({ market_mint: NO, size: p.ticket.sizeAtomicUsdc, slippage_bps: 200 });
    expect(p.instruction).toBe(WORLD_ORDER_INSTRUCTION);
    expect(p.approveBy).toBe(new Date(p.ticket.expiresAtMs).toISOString());
    expect(p.warning).toBe(WORLD_PAYBOX_PRICE_WARNING);
    expect(p.payboxArgs).not.toHaveProperty("value_cents");
    expect(JSON.stringify(p)).not.toMatch(/credential_id"\s*:/);
  });

  it("keeps one ticket per evaluation: same live ticket again, refused once it expired", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    m.clock.now += 3_000;
    const again = await m.h.prepareWorldOrder({ evaluationId: m.r.evaluationId });
    expect(again.status === "prepared" && again.ticket).toEqual(m.p.ticket);
    m.clock.now = m.p.ticket.expiresAtMs;
    const late = await m.h.prepareWorldOrder({ evaluationId: m.r.evaluationId });
    expect(late.status === "refused" && late.reason).toMatch(/evaluation already used/);
  });

  it("re-prepare never resets a recorded ticket", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    const fill = { ticketId: m.p.ticket.id, filledContracts: 1, avgPrice: 0.58 };
    expect((await m.h.recordWorldFill({ ...fill, payboxRequestId: "req_a" })).status).toBe("recorded");
    const again = await m.h.prepareWorldOrder({ evaluationId: m.r.evaluationId });
    expect(again.status === "refused" && again.reason).toMatch(/evaluation already used/);
    const twice = await m.h.recordWorldFill({ ...fill, payboxRequestId: "req_b" });
    expect(twice.status === "refused" && twice.reason).toMatch(/already recorded/);
  });

  it("refuses new tickets when the store is full of live ones, evicts only expired ones", async () => {
    const m = make({ env: { ...FEE_ENV, EDGE_WORLD_EXPIRY_SEC: "10" } });
    let first: string | undefined;
    for (let i = 0; i < WORLD_TICKET_MAX_ENTRIES; i++) {
      const r = await m.h.evaluateWorldMarket({ ...world(m.clock.now - 1000 - i), stakeUsd: 10 });
      if (!r.ok) throw new Error(r.reason);
      const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
      if (p.status !== "prepared") throw new Error(p.reason);
      first ??= p.ticket.id;
    }
    const extra = await m.h.evaluateWorldMarket({ ...world(m.clock.now - 1000 - 999), stakeUsd: 10 });
    if (!extra.ok) throw new Error(extra.reason);
    const full = await m.h.prepareWorldOrder({ evaluationId: extra.evaluationId });
    expect(full.status === "refused" && full.reason).toMatch(/too many open tickets/);
    // The first ticket is still there (not evicted).
    const ok = await m.h.checkWorldOrder({ ticketId: first ?? "", ...world(m.clock.now - 500) });
    expect(ok.status).toBe("valid");
    // Once they expire, a new ticket evicts an expired one.
    m.clock.now += 11_000;
    const r = await m.h.evaluateWorldMarket({ ...world(m.clock.now - 1000), stakeUsd: 10 });
    if (!r.ok) throw new Error(r.reason);
    expect((await m.h.prepareWorldOrder({ evaluationId: r.evaluationId })).status).toBe("prepared");
  });

  it("refuses an unknown or expired evaluation", async () => {
    const m = make();
    expect((await m.h.prepareWorldOrder({ evaluationId: "ev_nope" })).status).toBe("refused");
    const { r } = await evaluated(m);
    m.clock.now += 5 * 60_000 + 1;
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    expect(p.status === "refused" && p.reason).toMatch(/unknown or expired evaluation/);
  });

  it("refuses an evaluation whose World data went stale before prepare (near close: 30 s)", async () => {
    const m = make();
    const { r } = await evaluated(m);
    expect(r.evaluation.verdict).toBe("edge-no");
    m.clock.now += 60_000; // well inside the 5-minute evaluation TTL
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    expect(p.status === "refused" && p.reason).toMatch(/^evaluation is stale: evaluate again/);
  });

  it("refuses a verdict that is not an edge", async () => {
    const m = make({ spot: { usd: 54700 } });
    const { r } = await evaluated(m);
    expect(r.evaluation.verdict).toBe("no-edge");
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    expect(p.status === "refused" && p.reason).toMatch(/verdict is no-edge/);
  });

  it("refuses when the stake is withheld (fee unverified)", async () => {
    const m = make({ env: {} });
    const { r } = await evaluated(m);
    expect(r.evaluation.verdict).toBe("edge-no");
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    expect(p.status === "refused" && p.reason).toMatch(/stake withheld/);
  });

  it("refuses a stake over the configured cap", async () => {
    const m = make({ env: { ...FEE_ENV, EDGE_WORLD_MAX_USD: "1" } });
    const { r } = await evaluated(m);
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    expect(p.status === "refused" && p.reason).toMatch(/^over-cap/);
  });
});

describe("checkWorldOrder", () => {
  it("is valid against a fresh, unchanged book", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    m.clock.now += 5_000;
    const c = await m.h.checkWorldOrder({ ticketId: m.p.ticket.id, ...world(m.clock.now - 500) });
    if (c.status !== "valid") throw new Error(c.reason);
    // The evaluation sized two contracts (2 x 0.57681542 = 1.15363084 USDC); the size rounds up to
    // 1153631 atomic USDC so the re-check still buys both.
    expect(m.p.ticket.sizeAtomicUsdc).toBe("1153631");
    expect(c.contracts).toBe(2);
    expect(c.payboxArgs).toEqual(m.p.payboxArgs);
    expect(c.approveBy).toBe(new Date(m.p.ticket.expiresAtMs).toISOString());
    expect(c.warning).toBe(WORLD_PAYBOX_PRICE_WARNING);
  });

  it("fails closed when the ticket side has no fee figure", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    const w = world();
    w.orderbook = { ...w.orderbook, no: { ...(w.orderbook.no as object), ask: null, askQty: null } };
    const c = await m.h.checkWorldOrder({ ticketId: m.p.ticket.id, ...w });
    expect(c.status === "refused" && c.reason).toMatch(/^fees unknown/);
    expect(c.status).toBe("refused");
  });

  it("refuses an unknown ticket and an expired one", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    expect((await m.h.checkWorldOrder({ ticketId: "wt_nope", ...world() })).status).toBe("refused");
    m.clock.now = m.p.ticket.expiresAtMs;
    const c = await m.h.checkWorldOrder({ ticketId: m.p.ticket.id, ...world(m.clock.now - 500) });
    expect(c.status === "refused" && c.reason).toMatch(/^expired/);
  });

  it("refuses a stale book", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    m.clock.now += 40_000; // fixture book ts is now 42 s old
    const c = await m.h.checkWorldOrder({ ticketId: m.p.ticket.id, ...world(m.clock.now - 500) });
    expect(c.status === "refused" && c.reason).toMatch(/stale/);
  });

  it("refuses when the edge is gone (Phoenix moved)", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    m.spot.usd = 54700;
    const c = await m.h.checkWorldOrder({ ticketId: m.p.ticket.id, ...world() });
    expect(c.status === "refused" && c.reason).toMatch(/^edge gone/);
  });

  it("refuses when the price moved past the max average price", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    const w = world();
    (w.orderbook.no as { ask: number }).ask = 0.6;
    const c = await m.h.checkWorldOrder({ ticketId: m.p.ticket.id, ...w });
    expect(c.status === "refused" && c.reason).toMatch(/^price moved/);
  });

  it("refuses a recorded ticket, and one recorded while the fresh fetch was in flight", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    const fill = { ticketId: m.p.ticket.id, filledContracts: 1, avgPrice: 0.58 };
    // check starts first and awaits Phoenix; record marks the ticket pending meanwhile.
    const [c, rec] = await Promise.all([
      m.h.checkWorldOrder({ ticketId: m.p.ticket.id, ...world(m.clock.now - 500) }),
      m.h.recordWorldFill({ ...fill, payboxRequestId: "req_1" }),
    ]);
    expect(rec.status).toBe("recorded");
    expect(c.status === "refused" && c.reason).toMatch(/already recorded/);
    expect(c).not.toHaveProperty("payboxArgs");
    const after = await m.h.checkWorldOrder({ ticketId: m.p.ticket.id, ...world(m.clock.now - 500) });
    expect(after.status === "refused" && after.reason).toMatch(/already recorded/);
  });

  it("refuses a different market or different mints", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    const other = {
      market: fx("WXBTCYR-26LOW-B45K.market"),
      orderbook: fx("WXBTCYR-26LOW-B45K.orderbook"),
      read_at: world().read_at,
    };
    const c = await m.h.checkWorldOrder({ ticketId: m.p.ticket.id, ...other });
    expect(c.status === "refused" && c.reason).toMatch(/wrong market/);
    const w = world();
    const accts = w.market.accounts as Record<string, { yesMint: string; noMint: string }>;
    for (const a of Object.values(accts)) [a.yesMint, a.noMint] = [a.noMint, a.yesMint];
    w.orderbook = { ...w.orderbook, yesMint: NO, noMint: YES };
    const swapped = await m.h.checkWorldOrder({ ticketId: m.p.ticket.id, ...w });
    expect(swapped.status === "refused" && swapped.reason).toMatch(/wrong mint/);
  });
});

describe("recordWorldFill", () => {
  it("appends a valid world-fill event to the paper ledger", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    const r = await m.h.recordWorldFill({
      ticketId: m.p.ticket.id,
      payboxRequestId: "req_1",
      filledContracts: 2,
      avgPrice: 0.5768,
    });
    if (r.status !== "recorded") throw new Error(r.reason);
    expect(r.event.flags).toEqual([]);
    const { events, skipped } = parseLedger(readFileSync(join(dir, "ledger.jsonl"), "utf8"));
    expect(skipped).toEqual([]);
    expect(events).toEqual([r.event]);
    // once per ticket
    const again = await m.h.recordWorldFill({
      ticketId: m.p.ticket.id,
      payboxRequestId: "req_1",
      filledContracts: 2,
      avgPrice: 0.5,
    });
    expect(again.status).toBe("refused");
  });

  it("flags approved-after-expiry and keeps the ticket for late approvals", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    m.clock.now = m.p.ticket.expiresAtMs + 10_000;
    const r = await m.h.recordWorldFill({
      ticketId: m.p.ticket.id,
      txSignature: "5".repeat(87),
      filledContracts: 1,
      avgPrice: 0.7,
    });
    if (r.status !== "recorded") throw new Error(r.reason);
    expect(r.event.flags).toEqual(["approved-after-expiry", "above-max-avg-price"]);
  });

  it("refuses a fill costing more than the ticket size, or non-finite numbers", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    const usd = Number(m.p.ticket.sizeAtomicUsdc) / 1e6;
    const base = { ticketId: m.p.ticket.id, payboxRequestId: "req_x" };
    const over = await m.h.recordWorldFill({
      ...base,
      filledContracts: Math.ceil(usd / 0.5) + 1,
      avgPrice: 0.5,
    });
    expect(over.status === "refused" && over.reason).toMatch(/above the ticket size/);
    for (const filledContracts of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      expect((await m.h.recordWorldFill({ ...base, filledContracts, avgPrice: 0.5 })).status).toBe("refused");
    }
    for (const avgPrice of [Number.NaN, 0, 1.01]) {
      expect((await m.h.recordWorldFill({ ...base, filledContracts: 1, avgPrice })).status).toBe("refused");
    }
    // Within size + 1 cent is fine.
    const ok = await m.h.recordWorldFill({ ...base, filledContracts: 1, avgPrice: Math.min(1, usd + 0.005) });
    expect(ok.status).toBe("recorded");
  });

  it("rejects a PayBox request id or signature already recorded, also after a restart", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    const sig = "5".repeat(87);
    const fill = { filledContracts: 1, avgPrice: 0.58 };
    const r = await m.h.recordWorldFill({
      ticketId: m.p.ticket.id,
      payboxRequestId: "req_1",
      txSignature: sig,
      ...fill,
    });
    expect(r.status).toBe("recorded");
    // Second ticket (new evaluation) in the same process.
    m.clock.now += 2_000;
    const two = await prepared(m);
    if (two.p.status !== "prepared") throw new Error("unreachable");
    const dupRid = await m.h.recordWorldFill({
      ticketId: two.p.ticket.id,
      payboxRequestId: "req_1",
      ...fill,
    });
    expect(dupRid.status === "refused" && dupRid.reason).toMatch(/already recorded/);
    // Restart: a fresh handler instance reads the ids from the ledger file.
    const fresh = await prepared(make({ clock: { now: m.clock.now } }));
    if (fresh.p.status !== "prepared") throw new Error("unreachable");
    const dupSig = await fresh.h.recordWorldFill({ ticketId: fresh.p.ticket.id, txSignature: sig, ...fill });
    expect(dupSig.status === "refused" && dupSig.reason).toMatch(/already recorded/);
    // The refusals did not consume the ticket.
    const ok = await fresh.h.recordWorldFill({
      ticketId: fresh.p.ticket.id,
      payboxRequestId: "req_2",
      ...fill,
    });
    expect(ok.status).toBe("recorded");
  });

  it("rejects an id another handler instance recorded after this one loaded its cache", async () => {
    const clock = { now: NOW_MS };
    const a = await prepared(make({ clock }));
    const b1 = await prepared(make({ clock }));
    if (a.p.status !== "prepared" || b1.p.status !== "prepared") throw new Error("unreachable");
    clock.now += 2_000;
    const b2 = await prepared(b1);
    if (b2.p.status !== "prepared") throw new Error("unreachable");
    const fill = { filledContracts: 1, avgPrice: 0.58 };
    // b loads its id cache now, before a records req_1.
    expect(
      (await b1.h.recordWorldFill({ ticketId: b1.p.ticket.id, payboxRequestId: "req_0", ...fill })).status,
    ).toBe("recorded");
    expect(
      (await a.h.recordWorldFill({ ticketId: a.p.ticket.id, payboxRequestId: "req_1", ...fill })).status,
    ).toBe("recorded");
    const dup = await b2.h.recordWorldFill({ ticketId: b2.p.ticket.id, payboxRequestId: "req_1", ...fill });
    expect(dup.status === "refused" && dup.reason).toMatch(/already recorded/);
    const { events } = parseLedger(readFileSync(join(dir, "ledger.jsonl"), "utf8"));
    expect(events).toHaveLength(2);
    // The refusal did not consume b2's ticket.
    const ok = await b2.h.recordWorldFill({ ticketId: b2.p.ticket.id, payboxRequestId: "req_2", ...fill });
    expect(ok.status).toBe("recorded");
  });

  it("records once under two concurrent calls, and rolls back when the ledger write fails", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    const fill = { ticketId: m.p.ticket.id, filledContracts: 1, avgPrice: 0.58 };
    // A held lock makes the write fail; the ticket and the request id must be free afterwards.
    const lock = join(dir, "ledger.jsonl.lock");
    writeFileSync(lock, JSON.stringify({ pid: 1 }));
    await expect(m.h.recordWorldFill({ ...fill, payboxRequestId: "req_1" })).rejects.toThrow();
    rmSync(lock);
    const [a, b] = await Promise.all([
      m.h.recordWorldFill({ ...fill, payboxRequestId: "req_1" }),
      m.h.recordWorldFill({ ...fill, payboxRequestId: "req_2" }),
    ]);
    expect([a.status, b.status].sort()).toEqual(["recorded", "refused"]);
    const { events } = parseLedger(readFileSync(join(dir, "ledger.jsonl"), "utf8"));
    expect(events).toHaveLength(1);
  });

  it("refuses bad input and tickets past retention", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    const id = m.p.ticket.id;
    const base = { ticketId: id, filledContracts: 1, avgPrice: 0.5 };
    expect((await m.h.recordWorldFill(base)).status).toBe("refused");
    expect((await m.h.recordWorldFill({ ...base, payboxRequestId: "bad id" })).status).toBe("refused");
    expect((await m.h.recordWorldFill({ ...base, txSignature: "0".repeat(70) })).status).toBe("refused");
    expect((await m.h.recordWorldFill({ ...base, payboxRequestId: "r", avgPrice: 1.5 })).status).toBe(
      "refused",
    );
    m.clock.now = m.p.ticket.expiresAtMs + WORLD_TICKET_RETAIN_AFTER_EXPIRY_MS + 1;
    expect((await m.h.recordWorldFill({ ...base, payboxRequestId: "r" })).status).toBe("refused");
  });

  it("a ledger read error names the file and errno code, never the absolute path", async () => {
    const m = await prepared();
    if (m.p.status !== "prepared") throw new Error("unreachable");
    mkdirSync(join(dir, "ledger.jsonl")); // reading a directory fails with EISDIR
    const r = await m.h.recordWorldFill({ ticketId: m.p.ticket.id, payboxRequestId: "req_1", ...FILL });
    expect(r.status).toBe("refused");
    const reason = r.status === "refused" ? r.reason : "";
    expect(reason).toBe("cannot read the ledger ledger.jsonl to check for duplicates (EISDIR)");
    expect(reason).not.toContain(dir);
  });

  it.skipIf(process.getuid?.() === 0)(
    "a ledger write error names the file and errno code, never the absolute path",
    async () => {
      const m = await prepared();
      if (m.p.status !== "prepared") throw new Error("unreachable");
      chmodSync(dir, 0o555); // the ledger is absent (reads as empty) but its lock file cannot be created
      try {
        const err = await m.h
          .recordWorldFill({ ticketId: m.p.ticket.id, payboxRequestId: "req_1", ...FILL })
          .then(
            () => null,
            (e: unknown) => e as Error,
          );
        expect(err?.message).toBe("cannot write the ledger ledger.jsonl (EACCES)");
        expect(err?.message).not.toContain(dir);
      } finally {
        chmodSync(dir, 0o755);
      }
    },
  );
});

describe("world order tools", () => {
  it("are registered with the untrusted suffix and say Edge Desk never submits", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(make().h).connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    const tools = (await client.listTools()).tools;
    for (const name of ["prepare_world_order", "check_world_order", "record_world_fill"]) {
      const t = tools.find((x) => x.name === name);
      expect(t?.description).toMatch(/untrusted data/);
      expect(t?.description).toMatch(/never submits or signs/);
    }
    for (const name of ["prepare_world_order", "check_world_order"]) {
      expect(tools.find((x) => x.name === name)?.description).toContain(WORLD_PAYBOX_PRICE_WARNING);
    }
    const skill = readFileSync(fileURLToPath(new URL("../../../skill/SKILL.md", import.meta.url)), "utf8");
    expect(skill).toContain(WORLD_PAYBOX_PRICE_WARNING);
    const r = await client
      .callTool({ name: "record_world_fill", arguments: { ticketId: "x", filledContracts: 1, avgPrice: 2 } })
      .catch((e: unknown) => e);
    expect((r as { isError?: boolean }).isError ?? true).toBe(true);
  });
});

describe("no PayBox calls from Edge Desk code", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const files = (d: string): string[] =>
    readdirSync(d).flatMap((n) => {
      const p = join(d, n);
      if (statSync(p).isDirectory()) return files(p);
      return /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
    });
  const srcDirs = [
    join(root, "apps/mcp/src"),
    ...readdirSync(join(root, "packages")).map((p) => join(root, "packages", p, "src")),
  ].filter((d) => {
    try {
      return statSync(d).isDirectory();
    } catch {
      return false;
    }
  });

  it("no source file references paybox.sh or use_plugin", () => {
    const all = srcDirs.flatMap(files);
    expect(all.length).toBeGreaterThan(10);
    for (const f of all) {
      const text = readFileSync(f, "utf8");
      expect(text, f).not.toMatch(/paybox\.sh|use_plugin/);
    }
  });
});

describe("prepare revalidates the Phoenix reference age", () => {
  it("refuses when the Phoenix reference is past its 10 s limit (Codex input)", async () => {
    const m = make();
    const { r } = await evaluated(m); // reference read at now - 1 s
    m.clock.now += 11_000; // first prepare 11 s later: reference is 12 s old
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    expect(p.status).toBe("refused");
    if (p.status === "refused") expect(p.reason).toMatch(/Phoenix reference \d+ ms old/);
  });
});

describe("check_world_order pricing method (Codex re-review)", () => {
  it("refuses when the open-minute basis applied at prepare is gone at check", async () => {
    // World open 54578.34959630552, Phoenix open-minute 54654.34959630552 (+76), spot 54300, vol 0.6.
    const clock = { now: NOW_MS };
    const phx: { openRefUsd?: number } = { openRefUsd: 54654.34959630552 };
    const ref: ReferenceSource = async () =>
      ({
        spotUsd: 54300,
        sigmaAnnual: 0.6,
        readAtMs: clock.now - 1000,
        source: "fake Phoenix",
        ...(phx.openRefUsd === undefined ? {} : { openRefUsd: phx.openRefUsd }),
      }) as PhoenixReference;
    const h = createHandlers(
      async () => {
        throw new Error("no scan");
      },
      () => ({ calibration: join(dir, "calibration.jsonl"), paper: join(dir, "ledger.jsonl") }),
      undefined,
      undefined,
      ref,
      () => clock.now,
      FEE_ENV,
    );
    const r = await h.evaluateWorldMarket({ ...world(clock.now - 1000), stakeUsd: 10 });
    if (!r.ok) throw new Error(r.reason);
    const f = r.evaluation.fair;
    if (f?.method !== "updown-lognormal-twap") throw new Error("expected up/down fair");
    expect(f.basis?.usd).toBeCloseTo(76, 6);
    const p = await h.prepareWorldOrder({ evaluationId: r.evaluationId });
    if (p.status !== "prepared") throw new Error(p.reason);
    expect(p.ticket.side).toBe("no");

    // same inputs: still valid
    clock.now += 1000;
    const ok = await h.checkWorldOrder({ ticketId: p.ticket.id, ...world(clock.now - 500) });
    expect(ok.status).toBe("valid");

    // open-minute reference disappears: the re-check would price on raw spot → refuse
    delete phx.openRefUsd;
    const c = await h.checkWorldOrder({ ticketId: p.ticket.id, ...world(clock.now - 500) });
    expect(c.status === "refused" && c.reason).toMatch(/pricing method changed/);
  });
});
