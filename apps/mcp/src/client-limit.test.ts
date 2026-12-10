import { describe, expect, it } from "vitest";
import { createIpLimiter, createUserLimits } from "./client-limit.js";
import { DEFAULT_HOSTED_LIMITS, type HostedLimits } from "./hosted-config.js";
import { createUsageStore } from "./usage-store.js";

const T0 = Date.parse("2026-12-10T12:00:00Z");

function setup(over: Partial<HostedLimits> = {}) {
  const clock = { now: T0 };
  const usage = createUsageStore({ dir: "/nonexistent", retentionDays: 90, clock: () => clock.now });
  const limits = { ...DEFAULT_HOSTED_LIMITS, userGlobalShare: 1, ...over };
  return { clock, usage, limits: createUserLimits(limits, usage, () => clock.now) };
}

describe("per-user limits", () => {
  it("burst then refuse with which limit and when it resets; other users unaffected", () => {
    const { limits, clock, usage } = setup();
    const alice = limits.forUser("alice");
    for (let i = 0; i < 10; i++) {
      expect(alice.take("suggest_world_quotes")).toBeNull();
      alice.done?.("suggest_world_quotes", false);
    }
    const refused = alice.take("suggest_world_quotes");
    expect(refused).toMatch(/^rate limited: 30 tool calls per minute, resets at 2026-12-10T12:00:02/);
    expect(limits.forUser("bob").take("suggest_world_quotes")).toBeNull();
    clock.now += 2_000;
    expect(alice.take("suggest_world_quotes")).toBeNull();
    expect(usage.callsToday("alice")).toBe(10);
  });

  it("caps World idea calls per user per day, separately from other tools", () => {
    const { limits, clock } = setup({ worldUserDailyCap: 3, userBurst: 100, userPerMinute: 6000 });
    const u = limits.forUser("u");
    for (const tool of ["list_ideas", "explain_idea", "list_ideas"]) {
      expect(u.take(tool)).toBeNull();
      u.done?.(tool, false);
    }
    expect(u.take("explain_idea")).toMatch(/daily cap of 3 World idea calls.*resets at 2026-12-11T00:00:00/);
    expect(u.take("list_ideas")).toMatch(/daily cap of 3 World idea calls/);
    // prepare_ticket with an idea id reads World data too, so it is refused; plain Phoenix tickets are not.
    expect(u.take("prepare_ticket_idea")).toMatch(/daily cap of 3 World idea calls/);
    expect(u.take("prepare_ticket")).toBeNull();
    // Other tools and other users are unaffected.
    expect(u.take("evaluate_world_market")).toBeNull();
    expect(limits.forUser("v").take("list_ideas")).toBeNull();
    // Resets the next UTC day.
    clock.now = Date.parse("2026-12-11T00:00:01Z");
    expect(u.take("list_ideas")).toBeNull();
  });

  it("parallel calls cannot overshoot the daily caps (admission reserves the allowance)", () => {
    const { limits, usage } = setup({
      dailyCap: 3,
      worldUserDailyCap: 2,
      userBurst: 100,
      userPerMinute: 6000,
    });
    const u = limits.forUser("u");
    usage.record("u", "ledger_summary", "ok");
    // Two in flight at once: the second takes the last daily slot, a third is refused before either ends.
    expect(u.take("list_ideas")).toBeNull();
    expect(u.take("explain_idea")).toBeNull();
    expect(u.take("evaluate_world_market")).toMatch(/daily cap of 3 tool calls/);
    u.done?.("list_ideas", false);
    u.done?.("explain_idea", true);
    expect(usage.callsToday("u")).toBe(3);
    expect(u.take("evaluate_world_market")).toMatch(/daily cap of 3 tool calls/);

    const v = limits.forUser("v");
    expect(v.take("list_ideas")).toBeNull();
    expect(v.take("list_ideas")).toBeNull();
    expect(v.take("explain_idea")).toMatch(/daily cap of 2 World idea calls/);
    // A finished call keeps counting; nothing is released twice.
    v.done?.("list_ideas", false);
    expect(v.take("list_ideas")).toMatch(/daily cap of 2 World idea calls/);
  });

  it("heavier tools have their own tighter bucket", () => {
    const { limits } = setup();
    const u = limits.forUser("u");
    expect(u.take("prepare_ticket")).toBeNull();
    expect(u.take("prepare_ticket")).toBeNull();
    expect(u.take("world_book_exposure")).toBeNull();
    expect(u.take("prepare_ticket")).toMatch(/prepare_ticket allows 6 calls per minute/);
    expect(u.take("evaluate_world_market")).toBeNull();
  });

  it("daily cap counts calls that ran, resets at the next UTC midnight, records limited calls", () => {
    const { limits, usage, clock } = setup({ dailyCap: 3, userBurst: 100, userPerMinute: 6000 });
    const u = limits.forUser("u");
    for (let i = 0; i < 3; i++) {
      expect(u.take("ledger_summary")).toBeNull();
      u.done?.("ledger_summary", i === 0);
    }
    expect(u.take("ledger_summary")).toBe(
      "rate limited: daily cap of 3 tool calls, resets at 2026-12-11T00:00:00.000Z",
    );
    clock.now = Date.parse("2026-12-11T00:00:01Z");
    expect(u.take("ledger_summary")).toBeNull();
    expect(usage.callsToday("u")).toBe(0);
  });

  it("global per-tool bucket protects upstream quotas across users", () => {
    const { limits } = setup({ globalToolBurst: 2, globalToolPerMinute: 2 });
    expect(limits.forUser("a").take("evaluate_world_market")).toBeNull();
    expect(limits.forUser("b").take("evaluate_world_market")).toBeNull();
    expect(limits.forUser("c").take("evaluate_world_market")).toMatch(/busy server-wide/);
    expect(limits.forUser("c").take("suggest_world_quotes")).toBeNull();
  });

  it("fair share: four accounts cannot starve a tool's global bucket", () => {
    // Defaults: 120/min burst 30 server-wide, each user at most 10% (12/min, burst 3).
    const { limits } = setup({ userGlobalShare: DEFAULT_HOSTED_LIMITS.userGlobalShare });
    let allowed = 0;
    for (const sub of ["farm1", "farm2", "farm3", "farm4"]) {
      const u = limits.forUser(sub);
      for (let i = 0; i < 10; i++) if (u.take("evaluate_world_market") === null) allowed += 1;
    }
    expect(allowed).toBe(12);
    const refused = limits.forUser("farm1").take("evaluate_world_market");
    expect(refused).toMatch(/12 calls per minute per user \(fair share\)/);
    // An honest user still gets through: the farm used 12 of the 30-call global burst.
    expect(limits.forUser("honest").take("evaluate_world_market")).toBeNull();
  });

  it("in-flight caps: per user, then global; release frees the slot", () => {
    const { limits } = setup({ userMaxInFlight: 2, globalMaxInFlight: 3 });
    expect(limits.acquire("a")).toBe("ok");
    expect(limits.acquire("a")).toBe("ok");
    expect(limits.acquire("a")).toBe("user");
    expect(limits.acquire("b")).toBe("ok");
    expect(limits.acquire("c")).toBe("global");
    limits.release("a");
    expect(limits.acquire("c")).toBe("ok");
    limits.release("zzz"); // unknown: no-op
  });

  it("idle users are evicted beyond maxUsers (bounded memory)", () => {
    const { limits, clock } = setup({ maxUsers: 2, userBurst: 1 });
    expect(limits.forUser("a").take("x")).toBeNull();
    expect(limits.forUser("a").take("x")).not.toBeNull();
    limits.forUser("b").take("x");
    clock.now += 11 * 60_000;
    limits.forUser("c").take("x");
    // a was evicted while idle: it starts with a fresh bucket.
    expect(limits.forUser("a").take("x")).toBeNull();
  });

  it("reports each tool name to the request note", () => {
    const { limits } = setup();
    const seen: string[] = [];
    limits.forUser("u", (t) => seen.push(t)).take("prepare_world_order");
    expect(seen).toEqual(["prepare_world_order"]);
  });
});

describe("ip limiter", () => {
  it("allows perMinute in a burst, then asks to wait", () => {
    const clock = { now: T0 };
    const ip = createIpLimiter(3, () => clock.now);
    expect(ip.take("1.2.3.4")).toBeNull();
    expect(ip.take("1.2.3.4")).toBeNull();
    expect(ip.take("1.2.3.4")).toBeNull();
    expect(ip.take("1.2.3.4")).toBe(20);
    expect(ip.take("5.6.7.8")).toBeNull();
    clock.now += 20_000;
    expect(ip.take("1.2.3.4")).toBeNull();
  });
});
