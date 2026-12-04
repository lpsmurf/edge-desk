import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseWorldPositions, WORLD_POSITIONS_MAX_AGE_MS, type WorldPositionsInput } from "./positions.js";

const fx = (name: string): any =>
  JSON.parse(readFileSync(new URL(`../fixtures/mcp/${name}.json`, import.meta.url), "utf8"));

const NOW = Date.parse("2026-12-03T16:10:00Z");
const READ_AT = "2026-12-03T16:09:50Z";
/** The recorded world_positions as_of is 2026-12-03T23:04:03Z: read 27 s before "now". */
const RAW_NOW = Date.parse("2026-12-03T23:04:30Z");
const RAW_READ_AT = "2026-12-03T23:04:03Z";
const WALLET = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";

/** world_filter_outcome_mints returns { markets: [market] }: composed from the verbatim market fixtures. */
const filterOutcomeMints = {
  markets: [fx("WXBTC60M-26DEC031600-60.market"), fx("WXBTCYR-26LOW-B45K.market")],
};
const [HOURLY, B45K] = filterOutcomeMints.markets;
const mint = (m: any, side: "yes" | "no"): string =>
  (Object.values(m.accounts)[0] as any)[side === "yes" ? "yesMint" : "noMint"];

const pos = (m: any, side: "yes" | "no", contracts: number, extra: Record<string, unknown> = {}) => ({
  market: m,
  mint: mint(m, side),
  side,
  contracts,
  source: "world_positions + world_filter_outcome_mints (PayBox), passed by agent",
  readAt: READ_AT,
  ...extra,
});

const input = (over: Partial<WorldPositionsInput> = {}): WorldPositionsInput => ({
  wallet: WALLET,
  positionsReadAt: READ_AT,
  positions: [pos(HOURLY, "yes", 10), pos(B45K, "yes", 50)],
  ...over,
});

const reason = (i: WorldPositionsInput): string => {
  const r = parseWorldPositions(i, { nowMs: NOW });
  if (r.ok) throw new Error("expected rejection");
  return r.reason;
};

describe("parseWorldPositions", () => {
  it("parses a two-position book from the recorded market objects", () => {
    const r = parseWorldPositions(input(), { nowMs: NOW });
    if (!r.ok) throw new Error(r.reason);
    expect(r.book.wallet).toBe(WALLET);
    expect(r.book.positions.map((p) => [p.snapshot.ticker, p.snapshot.kind, p.side, p.contracts])).toEqual([
      ["WXBTC60M-26DEC031600-60", "updown", "yes", 10],
      ["WXBTCYR-26LOW-B45K", "barrier-low", "yes", 50],
    ]);
    expect(r.book.positions[0]?.snapshot.book).toEqual({ yes: null, no: null });
  });

  it("echoes the recorded empty world_positions payload (address, as_of, coverage) without reading items", () => {
    const raw = { ...fx("positions/world_positions.empty"), address: WALLET };
    const r = parseWorldPositions(input({ rawPositions: raw, positions: [], positionsReadAt: RAW_READ_AT }), {
      nowMs: RAW_NOW,
    });
    if (!r.ok) throw new Error(r.reason);
    expect(r.book.raw).toMatchObject({
      address: WALLET,
      asOf: "2026-12-03T23:04:03.314758522+00:00",
      coverage: { historyAvailable: true, marketDataAvailable: true, tradesTruncated: false },
    });
    expect(r.book.positions).toEqual([]);
  });

  it("refuses false or truncated coverage and missing flags", () => {
    const raw = () => ({ ...fx("positions/world_positions.empty"), address: WALLET });
    const now = { nowMs: RAW_NOW };
    const cov = (c: Record<string, unknown>) => {
      const r = raw();
      r.coverage = { ...r.coverage, ...c };
      const out = parseWorldPositions(
        input({ rawPositions: r, positions: [], positionsReadAt: RAW_READ_AT }),
        now,
      );
      return out.ok ? "ok" : out.reason;
    };
    expect(cov({})).toBe("ok");
    expect(cov({ trades_truncated: true })).toMatch(/truncated/);
    expect(cov({ history_available: false })).toMatch(/history/);
    expect(cov({ market_data_available: false })).toMatch(/market data/);
    expect(cov({ market_data_available: undefined })).toMatch(/market data/);
    expect(cov({ trades_truncated: "no" })).toMatch(/booleans/);
  });

  it(`refuses a book older than ${WORLD_POSITIONS_MAX_AGE_MS / 1000} s (positionsReadAt, row readAt, as_of)`, () => {
    expect(reason(input({ positionsReadAt: "2020-01-01T00:00:00Z" }))).toMatch(/positionsReadAt is .* old/);
    const hourAgo = "2026-12-03T15:10:00Z";
    expect(reason(input({ positions: [pos(HOURLY, "yes", 1, { readAt: hourAgo })] }))).toMatch(
      /readAt is .* old/,
    );
    const raw = { ...fx("positions/world_positions.empty"), address: WALLET };
    const later = Date.parse("2026-12-03T23:10:00Z");
    const r = parseWorldPositions(
      input({ rawPositions: raw, positions: [], positionsReadAt: "2026-12-03T23:09:50Z" }),
      { nowMs: later },
    );
    expect(r.ok ? "ok" : r.reason).toMatch(/as_of is .* old/);
  });

  it("refuses mixed wallets", () => {
    const raw = fx("positions/world_positions.empty"); // address redacted, so it differs
    expect(reason(input({ rawPositions: raw }))).toMatch(/mixed wallets/);
    expect(
      reason(
        input({
          positions: [pos(HOURLY, "yes", 1, { wallet: "9rXiXP7tyoCGRwU5bpRXur5LQNvqzJyvbV7PSqVvRxUt" })],
        }),
      ),
    ).toMatch(/mixed wallets/);
  });

  it("refuses duplicate mints and a side that does not match the mint", () => {
    expect(reason(input({ positions: [pos(HOURLY, "yes", 1), pos(HOURLY, "yes", 2)] }))).toMatch(
      /duplicate mint/,
    );
    expect(reason(input({ positions: [{ ...pos(HOURLY, "yes", 1), side: "no" }] }))).toMatch(
      /not the NO mint/,
    );
    expect(reason(input({ positions: [{ ...pos(HOURLY, "yes", 1), side: "up" }] }))).toMatch(/side/);
  });

  it("refuses bad contracts: non-finite, negative, zero, fractional on whole-contract markets", () => {
    for (const c of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, "5"]) {
      expect(reason(input({ positions: [{ ...pos(HOURLY, "yes", 1), contracts: c }] }))).toMatch(/contracts/);
    }
    expect(reason(input({ positions: [pos(HOURLY, "yes", 1.5)] }))).toMatch(/whole/);
    const frac = { ...HOURLY, fractionalTradingEnabled: true };
    expect(parseWorldPositions(input({ positions: [pos(frac, "yes", 1.5)] }), { nowMs: NOW }).ok).toBe(true);
  });

  it("refuses read times in the future and bad wallets", () => {
    expect(reason(input({ positionsReadAt: "2026-12-03T17:00:00Z" }))).toMatch(/future/);
    expect(reason(input({ positions: [pos(HOURLY, "yes", 1, { readAt: "2026-12-03T17:00:00Z" })] }))).toMatch(
      /future/,
    );
    expect(reason(input({ positionsReadAt: "2026-12-03 16:00" }))).toMatch(/ISO/);
    expect(reason(input({ wallet: "not a wallet" }))).toMatch(/wallet/);
  });

  it("refuses an invalid market object via the World snapshot parser", () => {
    const bad = { ...HOURLY, closeTime: "soon" };
    expect(reason(input({ positions: [pos(bad, "yes", 1)] }))).toMatch(/closeTime/);
  });
});
