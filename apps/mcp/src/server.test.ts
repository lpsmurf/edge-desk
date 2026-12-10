import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { describe, expect, it } from "vitest";
import { createHandlers, type Handlers } from "./handlers.js";
import { createRateLimiter, rateLimitFromEnv } from "./rate-limit.js";
import { createServer } from "./server.js";

const idea = {
  id: "A",
  marketTicker: "T",
  outcome: "YES",
  netEdge: 0.1,
  actionable: true,
  dataMode: "live",
  reason: "ok",
};
const source = async () =>
  ({
    dataMode: "live",
    generatedAt: "2026-12-02T00:00:00.000Z",
    notes: [],
    coverage: { series: [], ok: [], failed: [] },
    errors: [],
    ideas: [idea],
  }) as never;

async function connect(src: typeof source) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(
    createHandlers(
      src,
      () => ({
        calibration: "/nonexistent/calibration.jsonl",
        paper: "/nonexistent/ledger.jsonl",
      }),
      async () => {
        throw new Error("offline");
      },
    ),
  ).connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  return client;
}
const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]?.text ?? "";

describe("mcp server", () => {
  it("lists tools, none can sign", async () => {
    const c = await connect(source);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "check_world_order",
      "evaluate_world_market",
      "explain_idea",
      "ledger_summary",
      "list_ideas",
      "open_order_in_wallet",
      "prepare_ticket",
      "prepare_world_order",
      "record_world_fill",
      "suggest_world_quotes",
      "world_book_exposure",
    ]);
    for (const t of tools) expect(t.description).toMatch(/untrusted/);
  });

  it("calls each tool", async () => {
    const c = await connect(source);
    expect(JSON.parse(text(await c.callTool({ name: "list_ideas", arguments: { limit: 5 } }))).count).toBe(1);
    expect(JSON.parse(text(await c.callTool({ name: "explain_idea", arguments: { id: "A" } }))).idea.id).toBe(
      "A",
    );
    expect(
      JSON.parse(text(await c.callTool({ name: "prepare_ticket", arguments: { id: "A" } }))).status,
    ).toBe("unavailable");
    expect(JSON.parse(text(await c.callTool({ name: "ledger_summary", arguments: {} }))).available).toBe(
      false,
    );
  });

  it("returns structured errors and survives upstream failure and bad input", async () => {
    const c = await connect(async () => {
      throw new Error("upstream down");
    });
    const r = await c.callTool({ name: "list_ideas", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/upstream down/);
    const bad = await c.callTool({ name: "list_ideas", arguments: { limit: -1 } }).catch((e: unknown) => e);
    expect((bad as { isError?: boolean }).isError ?? true).toBe(true);
    expect((await c.listTools()).tools.length).toBe(11);
  });

  it("rejects non-address authority without echoing it", async () => {
    const c = await connect(source);
    const secrets = [
      "a".repeat(64),
      "abandon ability able about above absent absorb abstract absurd abuse access accident",
      "2".repeat(88),
    ];
    for (const authority of secrets) {
      const r = await c
        .callTool({
          name: "prepare_ticket",
          arguments: { phoenix: { symbol: "SOL", side: "buy", baseUnits: 1, authority } },
        })
        .catch((e: unknown) => ({ isError: true, content: [{ text: String(e) }] }));
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r)).not.toContain(authority);
    }
    const ok = await c.callTool({
      name: "prepare_ticket",
      arguments: {
        phoenix: { symbol: "SOL", side: "buy", baseUnits: 1, authority: "11111111111111111111111111111111" },
      },
    });
    expect(ok.isError).toBeFalsy();
    expect(JSON.parse(text(ok)).status).toBe("unavailable");
  });

  it("gives every tool a title and annotations, prepare/record tools not read-only", async () => {
    const c = await connect(source);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "evaluate_world_market",
      "suggest_world_quotes",
      "prepare_world_order",
      "check_world_order",
      "record_world_fill",
      "world_book_exposure",
      "list_ideas",
      "explain_idea",
      "prepare_ticket",
      "open_order_in_wallet",
      "ledger_summary",
    ]);
    for (const t of tools) {
      expect(t.title).toBeTruthy();
      expect(t.inputSchema.type).toBe("object");
      const writes = /^(prepare|record)_/.test(t.name);
      expect(t.annotations?.readOnlyHint).toBe(!writes);
      if (writes) expect(t.annotations?.destructiveHint).toBe(false);
      expect(typeof t.annotations?.openWorldHint).toBe("boolean");
    }
  });
});

describe("rate limiter", () => {
  it("allows a burst, refuses with a retry hint, then refills", () => {
    let now = 0;
    const l = createRateLimiter({ perMinute: 60, burst: 2 }, () => now);
    expect(l.take("x")).toBeNull();
    expect(l.take("x")).toBeNull();
    expect(l.take("x")).toMatch(/rate limited: x allows 60 calls per minute \(burst 2\); retry in 1 s/);
    expect(l.take("y")).toBeNull();
    now = 1000;
    expect(l.take("x")).toBeNull();
    expect(l.take("x")).not.toBeNull();
  });

  it("reads env with safe fallbacks", () => {
    expect(rateLimitFromEnv({})).toEqual({ perMinute: 60, burst: 20 });
    expect(rateLimitFromEnv({ EDGE_MCP_RATE_PER_MIN: "5", EDGE_MCP_RATE_BURST: "3" })).toEqual({
      perMinute: 5,
      burst: 3,
    });
    expect(rateLimitFromEnv({ EDGE_MCP_RATE_PER_MIN: "-1", EDGE_MCP_RATE_BURST: "x" })).toEqual({
      perMinute: 60,
      burst: 20,
    });
  });

  it("returns isError from the tool once the bucket is empty", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const handlers = createHandlers(source, () => ({
      calibration: "/nonexistent/c",
      paper: "/nonexistent/p",
    }));
    await createServer(handlers, createRateLimiter({ perMinute: 1, burst: 1 })).connect(a);
    const c = new Client({ name: "test", version: "0" });
    await c.connect(b);
    expect((await c.callTool({ name: "ledger_summary", arguments: {} })).isError).toBeFalsy();
    const r = await c.callTool({ name: "ledger_summary", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/rate limited: ledger_summary/);
  });
});

describe("prepare_ticket limit name", () => {
  it("an idea id is charged as prepare_ticket_idea (World allowance); Phoenix orders as prepare_ticket", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const handlers = createHandlers(source, () => ({
      calibration: "/nonexistent/c",
      paper: "/nonexistent/p",
    }));
    const taken: string[] = [];
    const spy = {
      take: (tool: string) => {
        taken.push(tool);
        return null;
      },
    };
    await createServer(handlers, spy).connect(a);
    const c = new Client({ name: "test", version: "0" });
    await c.connect(b);
    await c.callTool({ name: "prepare_ticket", arguments: { id: "some-idea" } });
    await c.callTool({ name: "prepare_ticket", arguments: { side: "buy" } });
    expect(taken).toEqual(["prepare_ticket_idea", "prepare_ticket"]);
  });
});

describe("serveStdio factory", () => {
  const serve = async (versionNegotiation?: { mode: { pin: string } }) => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const handlers = createHandlers(source, () => ({
      calibration: "/nonexistent/c",
      paper: "/nonexistent/p",
    }));
    let built = 0;
    const handle = serveStdio(
      () => {
        built++;
        return createServer(handlers);
      },
      { transport: a },
    );
    const c = new Client({ name: "test", version: "0" }, versionNegotiation ? { versionNegotiation } : {});
    await c.connect(b);
    return { c, handle, built: () => built };
  };

  for (const era of ["legacy", "2026-07-28"] as const) {
    it(`serves ${era} clients with the same tools`, async () => {
      const { c, handle, built } = await serve(era === "legacy" ? undefined : { mode: { pin: era } });
      if (era !== "legacy") expect(c.getNegotiatedProtocolVersion()).toBe(era);
      expect((await c.listTools()).tools).toHaveLength(11);
      const r = await c.callTool({ name: "list_ideas", arguments: { limit: 1 } });
      expect(JSON.parse(text(r)).count).toBe(1);
      expect(built()).toBeGreaterThan(0);
      await handle.close();
    });
  }

  it("passes the request's AbortSignal to network handlers", async () => {
    let seen: AbortSignal | undefined;
    const handlers = {
      ...createHandlers(source),
      evaluateWorldMarket: async (_input: unknown, call?: { signal?: AbortSignal }) => {
        seen = call?.signal;
        return { ok: false, reason: "test" };
      },
    } as unknown as Handlers;
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(handlers).connect(a);
    const c = new Client({ name: "test", version: "0" });
    await c.connect(b);
    await c.callTool({
      name: "evaluate_world_market",
      arguments: { market: {}, orderbook: {}, read_at: "2026-12-02T00:00:00Z", stakeUsd: 1 },
    });
    expect(seen).toBeInstanceOf(AbortSignal);
  });
});
