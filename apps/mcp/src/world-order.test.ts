import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type PhoenixReference, parseLedger } from "@edge-desk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createHandlers,
  type ReferenceSource,
  WORLD_ORDER_INSTRUCTION,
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
    expect(p.ticket.sizeAtomicUsdc).toBe(String(Math.floor(r.evaluation.suggestedStakeUsd * 1e6 + 1e-6)));
    expect(p.ticket.expiresAtMs - p.ticket.createdAtMs).toBe(120_000);
    expect(p.payboxTool).toBe("world_buy_outcome");
    expect(p.payboxArgs).toEqual({ market_mint: NO, size: p.ticket.sizeAtomicUsdc, slippage_bps: 200 });
    expect(p.instruction).toBe(WORLD_ORDER_INSTRUCTION);
    expect(JSON.stringify(p)).not.toMatch(/credential_id"\s*:/);
  });

  it("refuses an unknown or expired evaluation", async () => {
    const m = make();
    expect((await m.h.prepareWorldOrder({ evaluationId: "ev_nope" })).status).toBe("refused");
    const { r } = await evaluated(m);
    m.clock.now += 5 * 60_000 + 1;
    const p = await m.h.prepareWorldOrder({ evaluationId: r.evaluationId });
    expect(p.status === "refused" && p.reason).toMatch(/unknown or expired evaluation/);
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
    expect(c.contracts).toBe(2);
    expect(c.payboxArgs).toEqual(m.p.payboxArgs);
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
