import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PhoenixReference } from "@edge-desk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import {
  createHandlers,
  EVALUATION_MAX_ENTRIES,
  EVALUATION_TTL_MS,
  type ReferenceSource,
  settlementNamesOnly,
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
const READ_AT = new Date(1796313709 * 1000).toISOString();
const live = () => ({
  market: fx("WXBTC60M-26DEC031600-60.market"),
  orderbook: fx("WXBTC60M-26DEC031600-60.orderbook"),
  read_at: READ_AT,
  stakeUsd: 10,
});
const barrier = () => ({
  market: fx("WXBTCYR-26LOW-B45K.market"),
  orderbook: fx("WXBTCYR-26LOW-B45K.orderbook"),
  read_at: READ_AT,
  stakeUsd: 10,
});

const ref: PhoenixReference = {
  spotUsd: 54700,
  sigmaAnnual: 0.6,
  readAtMs: NOW_MS - 1000,
  source: "fake Phoenix",
};
const calls: string[] = [];
const referenceSource: ReferenceSource = async (asset) => {
  calls.push(asset);
  return ref;
};
const make = (clockMs: { now: number } = { now: NOW_MS }, src: ReferenceSource = referenceSource) =>
  createHandlers(
    async () => {
      throw new Error("no scan");
    },
    undefined,
    undefined,
    undefined,
    src,
    () => clockMs.now,
  );

describe("evaluateWorldMarket handler", () => {
  it("evaluates the live fixture: no-edge, fair YES 0.637445, id and hash", async () => {
    const h = make();
    const r = await h.evaluateWorldMarket(live());
    if (!r.ok) throw new Error(r.reason);
    expect(r.evaluation.verdict).toBe("no-edge");
    expect(r.evaluation.fair?.yes).toBeCloseTo(0.637445, 5);
    expect(r.evaluationId).toBe(`ev_${r.inputHash.slice(0, 16)}`);
    expect(r.inputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.snapshotSource).toMatch(/passed by agent/);
    expect(calls).toContain("BTC");
    // same inputs, same id
    const again = await h.evaluateWorldMarket(live());
    expect(again.ok && again.evaluationId).toBe(r.evaluationId);
    // different stake, different id
    const other = await h.evaluateWorldMarket({ ...live(), stakeUsd: 20 });
    expect(other.ok && other.evaluationId).not.toBe(r.evaluationId);
  });

  it("passes parser rejections through (mint mismatch)", async () => {
    const i = live();
    i.orderbook = { ...i.orderbook, yesMint: "11111111111111111111111111111111" };
    const r = await make().evaluateWorldMarket(i);
    expect(r).toEqual({ ok: false, reason: "orderbook is for a different market" });
  });

  it("refuses unsupported assets and a failing reference", async () => {
    const i = live();
    i.market = { ...i.market, ticker: "WXDOGE60M-26DEC031600-60" };
    const r = await make().evaluateWorldMarket(i);
    expect(r.ok).toBe(false);
    const down = await make(undefined, async () => {
      throw new Error("phoenix down");
    }).evaluateWorldMarket(live());
    expect(down.ok === false && down.reason).toMatch(/phoenix down/);
  });

  it("rejects bad stake", async () => {
    expect((await make().evaluateWorldMarket({ ...live(), stakeUsd: 0 })).ok).toBe(false);
    expect((await make().evaluateWorldMarket({ ...live(), stakeUsd: 1001 })).ok).toBe(false);
  });

  it("barrier market: needs a YTD extreme, asks for the long-window vol, then prices the touch", async () => {
    const seen: ({ openTimeMs?: number; longVol?: boolean } | undefined)[] = [];
    const longRef: ReferenceSource = async (_asset, _now, opts) => {
      seen.push(opts);
      return {
        spotUsd: 51_987,
        sigmaAnnual: 0.5,
        readAtMs: NOW_MS - 1000,
        source: "fake Phoenix (14 d hourly)",
        volWindow: "14 d of closed 1h candles (336 hourly returns)",
      };
    };
    const h = make(undefined, longRef);
    const none = await h.evaluateWorldMarket(barrier());
    if (!none.ok) throw new Error(none.reason);
    expect(none.evaluation.verdict).toBe("not-actionable");
    expect(none.evaluation.reasons[0]).toContain("needs YTD extreme");
    expect(seen[0]?.longVol).toBe(true);

    const observedAt = new Date(NOW_MS - 3_600_000).toISOString();
    const r = await h.evaluateWorldMarket({
      ...barrier(),
      ytdExtreme: { kind: "low", valueUsd: 74_500, source: "user-confirmed", observedAt },
    });
    if (!r.ok) throw new Error(r.reason);
    const f = r.evaluation.fair;
    if (f?.method !== "barrier-touch") throw new Error("expected a barrier fair value");
    expect(f.yes).toBeGreaterThan(0.3);
    expect(f.yes).toBeLessThan(0.33);
    expect(f.model).toBe("touch, zero drift, continuous monitoring");
    expect(f.inputs.ytdSource).toBe("user-confirmed");
    expect(r.evaluation.verdict).toBe("edge-yes");

    const bad = await h.evaluateWorldMarket({
      ...barrier(),
      ytdExtreme: { kind: "low", valueUsd: 74_500, source: "x", observedAt: "yesterday" },
    });
    expect(bad.ok).toBe(false);
  });

  it("stores evaluations for 5 minutes", async () => {
    const clock = { now: NOW_MS };
    const h = make(clock);
    const r = await h.evaluateWorldMarket(live());
    if (!r.ok) throw new Error(r.reason);
    const hit = h.getEvaluation(r.evaluationId, NOW_MS + 1000);
    expect(hit?.inputHash).toBe(r.inputHash);
    expect(hit?.evaluation.verdict).toBe("no-edge");
    expect(h.getEvaluation("ev_nope", NOW_MS)).toBeUndefined();
    expect(h.getEvaluation(r.evaluationId, NOW_MS + EVALUATION_TTL_MS + 1)).toBeUndefined();
    expect(h.getEvaluation(r.evaluationId, NOW_MS)).toBeUndefined(); // expired entries are dropped
  });

  it("evicts the oldest entry beyond the cap", async () => {
    const h = make();
    const first = await h.evaluateWorldMarket({ ...live(), stakeUsd: 1 });
    if (!first.ok) throw new Error(first.reason);
    for (let k = 0; k < EVALUATION_MAX_ENTRIES; k++) {
      await h.evaluateWorldMarket({ ...live(), stakeUsd: 2 + k / 1000 });
    }
    expect(h.getEvaluation(first.evaluationId, NOW_MS)).toBeUndefined();
  });
});

describe("evaluate_world_market tool", () => {
  async function connect() {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(make()).connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    return client;
  }
  const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]?.text ?? "";

  it("is registered, explains the flow, and returns an evaluation", async () => {
    const c = await connect();
    const tool = (await c.listTools()).tools.find((t) => t.name === "evaluate_world_market");
    expect(tool?.description).toMatch(/world_get_markets/);
    expect(tool?.description).toMatch(/world_orderbook/);
    expect(tool?.description).toMatch(/untrusted/);
    const r = await c.callTool({ name: "evaluate_world_market", arguments: live() });
    expect(JSON.parse(text(r)).evaluation.verdict).toBe("no-edge");
  });

  it("validates input", async () => {
    const c = await connect();
    for (const bad of [
      { ...live(), stakeUsd: 5000 },
      { ...live(), kellyFraction: 2 },
      { ...live(), market: "x" },
    ]) {
      const r = await c.callTool({ name: "evaluate_world_market", arguments: bad }).catch((e: unknown) => e);
      expect((r as { isError?: boolean }).isError ?? true).toBe(true);
    }
  });
});

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
describe("edge evaluate CLI", () => {
  // A market with a mint mismatch is refused before any network call, so these run offline.
  const bad = () => {
    const i = live();
    return { ...i, orderbook: { ...i.orderbook, yesMint: "11111111111111111111111111111111" } };
  };
  const run = (args: string[], input?: string) =>
    spawnSync(process.execPath, [CLI, "evaluate", ...args], { input, encoding: "utf8" });

  it.skipIf(!existsSync(CLI))("reads a file and refuses with the reason", () => {
    const dir = mkdtempSync(join(tmpdir(), "edge-eval-"));
    try {
      const f = join(dir, "in.json");
      writeFileSync(f, JSON.stringify(bad()));
      const r = run(["--world-json", f, "--stake", "10"]);
      expect(r.stdout).toMatch(/refused: orderbook is for a different market/);
      expect(r.status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!existsSync(CLI))("reads stdin and prints --json", () => {
    const r = run(["--world-json", "-", "--stake", "10", "--json"], JSON.stringify(bad()));
    expect(JSON.parse(r.stdout)).toEqual({ ok: false, reason: "orderbook is for a different market" });
    const { stakeUsd: _s, ...noStake } = bad();
    expect(run(["--world-json", "-"], JSON.stringify(noStake)).stderr).toMatch(/--stake/);
  });
});

describe("Codex re-review fixes", () => {
  it("uses the clock after the Phoenix fetch for freshness", async () => {
    const clock = { now: NOW_MS };
    const slow: ReferenceSource = async () => {
      clock.now = NOW_MS + 40_000; // fetch takes 40 s: the World book is now stale
      return { ...ref, readAtMs: clock.now };
    };
    const r = await make(clock, slow).evaluateWorldMarket(live());
    if (!r.ok) throw new Error(r.reason);
    expect(r.evaluation.verdict).toBe("stale");
  });

  it("rejects a payload whose ticker names a different asset than the event", async () => {
    const i = live();
    (i.market as { ticker: string }).ticker = "WXETH60M-26DEC031600-60";
    const r = await make().evaluateWorldMarket(i);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/disagrees with asset ETH/);
  });

  it("rejects a settlement rule that is not the time-weighted average", async () => {
    const i = live();
    const sec = (i.market as { rulesSecondary: { template: string } }).rulesSecondary;
    sec.template = "Each price is the maximum over the {window}-second window ending at that time.";
    const r = await make().evaluateWorldMarket(i);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/time-weighted average/);
  });

  it("rejects a Phoenix reference timestamped in the future", async () => {
    const future: ReferenceSource = async () => ({ ...ref, readAtMs: NOW_MS + 86_400_000 });
    const r = await make({ now: NOW_MS }, future).evaluateWorldMarket(live());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/future/);
  });
});

describe("final review hardening", () => {
  it("rejects an open price far from Phoenix at the open minute", async () => {
    const src: ReferenceSource = async () => ({ ...ref, openRefUsd: 52000 });
    const r = await make({ now: NOW_MS }, src).evaluateWorldMarket(live());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/from Phoenix BTC at the open minute/);
  });

  it("accepts an open price close to Phoenix and passes the open time to the reference", async () => {
    let seen: number | undefined;
    const src: ReferenceSource = async (_a, _n, o) => {
      seen = o?.openTimeMs;
      return { ...ref, openRefUsd: 54600 };
    };
    const r = await make({ now: NOW_MS }, src).evaluateWorldMarket(live());
    if (!r.ok) throw new Error(r.reason);
    expect(seen).toBe(1796313600 * 1000);
    expect(r.evaluation.reasons.join(" ")).not.toContain("not cross-checked against Phoenix");
  });

  it("applies the open-minute basis from the reference's openRefUsd (spec 015)", async () => {
    const src: ReferenceSource = async () => ({ ...ref, openRefUsd: 54600 });
    const r = await make({ now: NOW_MS }, src).evaluateWorldMarket(live());
    if (!r.ok) throw new Error(r.reason);
    const f = r.evaluation.fair;
    if (f?.method !== "updown-lognormal-twap") throw new Error("expected up/down fair");
    // fixture open 54578.34959630552: Phoenix 54600 at the open minute → basis ≈ +21.65
    expect(f.basis?.usd).toBeCloseTo(54600 - 54578.34959630552, 6);
    expect(f.basis?.spotAdjustedUsd).toBeCloseTo(54700 - (54600 - 54578.34959630552), 6);
    const raw = await make().evaluateWorldMarket(live());
    if (!raw.ok) throw new Error(raw.reason);
    expect(f.yes).toBeLessThan(raw.evaluation.fair?.yes as number);
  });

  it("withholds the stake when the open price has neither a subtitle nor a Phoenix check", async () => {
    const i = live();
    delete (i.market as { yesSubTitle?: string }).yesSubTitle;
    const r = await make().evaluateWorldMarket(i);
    if (!r.ok) throw new Error(r.reason);
    expect(r.evaluation.suggestedStakeUsd).toBe(0);
    expect(r.evaluation.reasons.join(" ")).toContain("stake withheld: open price unverified");
  });
});

describe("settlementNamesOnly", () => {
  it.each([
    ["Chainlink BTC/USD 60-second time-weighted average", true],
    ["Chainlink WBTC/USD 60-second time-weighted average", false],
    ["ETH/USD,BTC/USD", false],
    ["The Bitcoin price is the BTC/USD price reported on-chain by Chainlink", true],
    ["no pair here", false],
  ])("%s -> %s", (src, ok) => {
    expect(settlementNamesOnly(src, "BTC")).toBe(ok);
  });
});
