import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildWorldOrderTicket,
  DEFAULT_WORLD_ORDER_LIMITS,
  type WorldOrderError,
  type WorldOrderInput,
  worldBuyOutcomeArgs,
  worldOrderLimitsFromEnv,
} from "./world-order.js";

const YES = "DfdoMGxg6G1prkPSErYzfZw2v2MMJpWVEvXhG6WjpUcF";
const NO = "9rXiXP7tyoCGRwU5bpRXur5LQNvqzJyvbV7PSqVvRxUt";
const NOW = 1_796_313_710_000;

const input = (over: Partial<WorldOrderInput> = {}): WorldOrderInput => ({
  evaluationId: "ev_0123456789abcdef",
  inputHash: "a".repeat(64),
  ticker: "WXBTC60M-26DEC031600-60",
  title: "BTC price up in next 60 mins?",
  side: "no",
  mint: NO,
  yesMint: YES,
  noMint: NO,
  stakeUsd: 4.61452336,
  avgPrice: 0.57681542,
  netEdgePerContract: 0.1,
  contracts: 8,
  ...over,
});

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as WorldOrderError).reason;
  }
  throw new Error("expected a refusal");
};

interface JsonSchema {
  properties: Record<string, { type: string | string[] }>;
  required: string[];
}
const contract = JSON.parse(
  readFileSync(fileURLToPath(new URL("../fixtures/paybox-world-contract.json", import.meta.url)), "utf8"),
) as { world_buy_outcome: JsonSchema };

/** Minimal JSON Schema check for the flat PayBox input object. */
function schemaProblems(args: Record<string, unknown>, schema: JsonSchema, omit: string[]): string[] {
  const problems: string[] = [];
  for (const r of schema.required) if (!omit.includes(r) && !(r in args)) problems.push(`missing ${r}`);
  for (const [k, v] of Object.entries(args)) {
    const prop = schema.properties[k];
    if (!prop) {
      problems.push(`extra ${k}`);
      continue;
    }
    const types = Array.isArray(prop.type) ? prop.type : [prop.type];
    const ok = types.some((t) =>
      t === "integer" ? Number.isInteger(v) : t === "null" ? v === null : typeof v === t,
    );
    if (!ok) problems.push(`wrong type ${k}`);
  }
  return problems;
}

describe("buildWorldOrderTicket", () => {
  it("builds a ticket from the evaluation with default limits", () => {
    const t = buildWorldOrderTicket(input(), DEFAULT_WORLD_ORDER_LIMITS, NOW);
    expect(t.id).toMatch(/^wt_[0-9a-f]{16}$/);
    expect(t.mint).toBe(NO);
    expect(t.sizeAtomicUsdc).toBe("4614524"); // rounded up to cover 8 × 0.57681542 = 4.61452336
    expect(t.maxAvgPrice).toBeCloseTo(0.57681542 * 1.02, 10);
    expect(t.slippageBps).toBe(200);
    expect(t.expiresAtMs - t.createdAtMs).toBe(120_000);
    expect(t.minNetEdge).toBe(0.02);
    // deterministic id for the same body, new id at another time
    expect(buildWorldOrderTicket(input(), undefined, NOW).id).toBe(t.id);
    expect(buildWorldOrderTicket(input(), undefined, NOW + 1).id).not.toBe(t.id);
  });

  it("rounds float noise correctly and caps maxAvgPrice at 1", () => {
    expect(buildWorldOrderTicket(input({ stakeUsd: 10.03 }), undefined, NOW).sizeAtomicUsdc).toBe("10030000");
    expect(buildWorldOrderTicket(input({ avgPrice: 0.995 }), undefined, NOW).maxAvgPrice).toBe(1);
  });

  it("refuses every bad input with a typed reason", () => {
    const b = (o: Partial<WorldOrderInput>) => () => buildWorldOrderTicket(input(o), undefined, NOW);
    expect(refusal(b({ stakeUsd: 0 }))).toBe("no-stake");
    expect(refusal(b({ stakeUsd: -1 }))).toBe("no-stake");
    expect(refusal(b({ stakeUsd: 25.01 }))).toBe("over-cap");
    expect(refusal(b({ netEdgePerContract: 0.019 }))).toBe("edge-below-min");
    expect(refusal(b({ mint: "0OIl" }))).toBe("invalid-mint");
    expect(refusal(b({ mint: YES }))).toBe("mint-side-mismatch");
    expect(refusal(b({ side: "yes" }))).toBe("mint-side-mismatch");
    expect(refusal(b({ yesMint: NO }))).toBe("mint-side-mismatch");
    expect(refusal(b({ stakeUsd: 0.009 }))).toBe("size-too-small");
    expect(refusal(b({ avgPrice: 1.1 }))).toBe("invalid-input");
    expect(refusal(b({ contracts: 0 }))).toBe("invalid-input");
  });

  it("refuses limits beyond the hard caps", () => {
    const over = { ...DEFAULT_WORLD_ORDER_LIMITS, maxUsd: 101 };
    expect(refusal(() => buildWorldOrderTicket(input(), over, NOW))).toBe("invalid-limits");
    const slip = { ...DEFAULT_WORLD_ORDER_LIMITS, slippageBps: 501 };
    expect(refusal(() => buildWorldOrderTicket(input(), slip, NOW))).toBe("invalid-limits");
    const exp = { ...DEFAULT_WORLD_ORDER_LIMITS, expirySec: 301 };
    expect(refusal(() => buildWorldOrderTicket(input(), exp, NOW))).toBe("invalid-limits");
    const edge = { ...DEFAULT_WORLD_ORDER_LIMITS, minNetEdge: 0.005 };
    expect(refusal(() => buildWorldOrderTicket(input(), edge, NOW))).toBe("invalid-limits");
  });
});

describe("worldOrderLimitsFromEnv", () => {
  it("uses defaults, accepts in-range values and ignores out-of-range ones with a note", () => {
    expect(worldOrderLimitsFromEnv({})).toEqual({ limits: DEFAULT_WORLD_ORDER_LIMITS, notes: [] });
    const ok = worldOrderLimitsFromEnv({ EDGE_WORLD_MAX_USD: "10", EDGE_WORLD_SLIPPAGE_BPS: "100" });
    expect(ok.limits).toMatchObject({ maxUsd: 10, slippageBps: 100 });
    const bad = worldOrderLimitsFromEnv({
      EDGE_WORLD_MAX_USD: "500",
      EDGE_WORLD_SLIPPAGE_BPS: "1.5",
      EDGE_WORLD_EXPIRY_SEC: "3600",
      EDGE_WORLD_MIN_NET_EDGE: "0",
    });
    expect(bad.limits).toEqual(DEFAULT_WORLD_ORDER_LIMITS);
    expect(bad.notes).toHaveLength(4);
  });
});

describe("worldBuyOutcomeArgs", () => {
  it("is exactly market_mint, size, slippage_bps and validates against the PayBox schema", () => {
    const t = buildWorldOrderTicket(input(), undefined, NOW);
    const args = worldBuyOutcomeArgs(t);
    expect(args).toEqual({ market_mint: NO, size: "4614524", slippage_bps: 200 });
    expect(Object.keys(args).sort()).toEqual(["market_mint", "size", "slippage_bps"]);
    expect("credential_id" in args).toBe(false);
    expect(schemaProblems({ ...args }, contract.world_buy_outcome, ["credential_id"])).toEqual([]);
    // the checker itself catches mistakes
    expect(schemaProblems({ ...args, size: 4614523 }, contract.world_buy_outcome, ["credential_id"])).toEqual(
      ["wrong type size"],
    );
    expect(schemaProblems({ ...args, extra: 1 }, contract.world_buy_outcome, ["credential_id"])).toEqual([
      "extra extra",
    ]);
    expect(schemaProblems({ ...args }, contract.world_buy_outcome, [])).toEqual(["missing credential_id"]);
  });

  it("validates for a range of tickets", () => {
    for (const stakeUsd of [0.01, 1, 7.77, 24.999999]) {
      for (const side of ["yes", "no"] as const) {
        const t = buildWorldOrderTicket(
          input({ stakeUsd, side, mint: side === "yes" ? YES : NO }),
          undefined,
          NOW,
        );
        const args = worldBuyOutcomeArgs(t);
        expect(schemaProblems({ ...args }, contract.world_buy_outcome, ["credential_id"])).toEqual([]);
        expect(args.size).toMatch(/^[0-9]+$/);
      }
    }
  });
  it("rounds the size up by less than one atomic unit and refuses when that crosses the cap", () => {
    const t = buildWorldOrderTicket(input({ stakeUsd: 2 * 0.57681542 }), DEFAULT_WORLD_ORDER_LIMITS, NOW);
    expect(t.sizeAtomicUsdc).toBe("1153631");
    const exact = buildWorldOrderTicket(input({ stakeUsd: 3 * 0.5 }), DEFAULT_WORLD_ORDER_LIMITS, NOW);
    expect(exact.sizeAtomicUsdc).toBe("1500000");
    expect(() =>
      buildWorldOrderTicket(input({ stakeUsd: 25.0000001 }), DEFAULT_WORLD_ORDER_LIMITS, NOW),
    ).toThrow();
  });
});
