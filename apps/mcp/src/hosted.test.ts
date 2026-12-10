// Hosted (shared, public) MCP server: config, tool policy, per-client isolation, limits, logging and the
// Streamable HTTP entry end to end (spec 029).
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { PhoenixReference } from "@edge-desk/core";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientRegistry, ConcurrencyGate, createHostedLimiter } from "./client-limit.js";
import {
  createHandlers,
  disabledScanSource,
  disabledSportsReferenceSource,
  POLYMARKET_DISABLED_REASON,
  type ReferenceSource,
  type SportsReferenceSource,
  WORLD_SCANS_DISABLED_REASON,
} from "./handlers.js";
import { DEFAULT_HOSTED_CONFIG, type HostedConfig, hostedConfigFromEnv } from "./hosted-config.js";
import { startHostedServer } from "./http.js";
import { createRateLimiter } from "./rate-limit.js";
import { createClientTagger, formatLogLine, type RequestLogEntry } from "./request-log.js";
import { createServer } from "./server.js";
import { HOSTED_NOTICE, hostedPolicy, LOCAL_POLICY, TOOL_POLICY } from "./tool-policy.js";

const fx = (name: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../packages/venue-world/fixtures/mcp/${name}.json`, import.meta.url)),
      "utf8",
    ),
  );
const NOW_MS = 1796313710 * 1000;
const WORLD = {
  market: fx("WXBTC60M-26DEC031600-60.market"),
  orderbook: fx("WXBTC60M-26DEC031600-60.orderbook"),
  read_at: new Date(NOW_MS - 1000).toISOString(),
};
const FEE_ENV = { EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0.01" };
const ref: ReferenceSource = async () =>
  ({ spotUsd: 54300, sigmaAnnual: 0.6, readAtMs: NOW_MS - 1000, source: "fake Phoenix" }) as PhoenixReference;
const LEDGER = () => ({ calibration: "/nonexistent/calibration.jsonl", paper: "/nonexistent/ledger.jsonl" });

/** Handlers as the hosted server builds them, offline: fake Phoenix, fixed clock. */
const hostedHandlers = (sports: SportsReferenceSource = disabledSportsReferenceSource) =>
  createHandlers(
    async () => {
      throw new Error("no scan");
    },
    LEDGER,
    undefined,
    undefined,
    ref,
    () => NOW_MS,
    FEE_ENV,
    sports,
    { idMode: "random", maxEvaluations: 3, maxTickets: 2, paperLedger: false },
  );

describe("hosted config", () => {
  it("defaults are strict and switches that widen exposure are off", () => {
    const c = hostedConfigFromEnv({});
    expect(c).toEqual(DEFAULT_HOSTED_CONFIG);
    expect(c.bindHost).toBe("127.0.0.1");
    expect(c.polymarketEnabled).toBe(false);
    expect(c.worldLive).toBe(false);
    expect(c.trustCloudflare).toBe(false);
    expect(c.webUrl).toBeUndefined();
  });

  it("reads env; invalid numbers fall back; only https web URLs", () => {
    const c = hostedConfigFromEnv({
      EDGE_MCP_ALLOWED_HOSTS: "MCP.Example.com, other.test",
      EDGE_MCP_CLIENT_RATE_PER_MIN: "abc",
      EDGE_MCP_MAX_BODY_BYTES: "999999999",
      EDGE_MCP_TOOL_TIMEOUT_MS: "5000",
      EDGE_POLYMARKET_ENABLED: "1",
      EDGE_MCP_DISABLED_TOOLS: "prepare_ticket",
      EDGE_DESK_URL: "http://evil.example",
    });
    expect(c.allowedHosts).toEqual(["mcp.example.com", "other.test"]);
    expect(c.clientPerMinute).toBe(DEFAULT_HOSTED_CONFIG.clientPerMinute);
    expect(c.maxBodyBytes).toBe(DEFAULT_HOSTED_CONFIG.maxBodyBytes);
    expect(c.toolTimeoutMs).toBe(5000);
    expect(c.polymarketEnabled).toBe(true);
    expect(c.disabledTools).toEqual(["prepare_ticket"]);
    expect(c.webUrl).toBeUndefined();
    expect(hostedConfigFromEnv({ EDGE_DESK_URL: "https://edgedesk.hfsp.cloud/x" }).webUrl).toBe(
      "https://edgedesk.hfsp.cloud",
    );
  });
});

async function toolNames(policy = LOCAL_POLICY) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(hostedHandlers(), createRateLimiter(), { policy }).connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  return (await client.listTools()).tools;
}

describe("tool policy", () => {
  it("has a rule for every registered tool (new tools must be classified)", async () => {
    const names = (await toolNames()).map((t) => t.name).sort();
    expect(names).toEqual(Object.keys(TOOL_POLICY).sort());
  });

  it("hosted: no ledger writes, no operator World key, notice in every description", async () => {
    const tools = await toolNames(hostedPolicy({ worldLive: false, hasWorldKey: true, disabledTools: [] }));
    const names = tools.map((t) => t.name);
    expect(names).not.toContain("record_world_fill");
    expect(names).not.toContain("list_ideas");
    expect(names).not.toContain("explain_idea");
    expect(names).toContain("evaluate_world_market");
    expect(names).toContain("prepare_ticket");
    for (const t of tools) expect(t.description).toContain(HOSTED_NOTICE);
  });

  it("idea tools need both the switch and a key; the kill switch removes any tool", () => {
    expect(
      hostedPolicy({ worldLive: true, hasWorldKey: false, disabledTools: [] }).allows("list_ideas"),
    ).toBe(false);
    expect(hostedPolicy({ worldLive: true, hasWorldKey: true, disabledTools: [] }).allows("list_ideas")).toBe(
      true,
    );
    const p = hostedPolicy({ worldLive: true, hasWorldKey: true, disabledTools: ["prepare_ticket"] });
    expect(p.allows("prepare_ticket")).toBe(false);
    expect(p.allows("record_world_fill")).toBe(false);
    expect(p.allows("a_future_tool")).toBe(false);
  });
});

describe("per-client isolation (random ids)", () => {
  it("identical inputs give different, unguessable evaluation ids per client", async () => {
    const a = hostedHandlers();
    const b = hostedHandlers();
    const ra = await a.evaluateWorldMarket({ ...WORLD, stakeUsd: 10 });
    const rb = await b.evaluateWorldMarket({ ...WORLD, stakeUsd: 10 });
    if (!ra.ok || !rb.ok) throw new Error("evaluation failed");
    expect(ra.inputHash).toBe(rb.inputHash);
    expect(ra.evaluationId).not.toBe(rb.evaluationId);
    expect(ra.evaluationId).not.toContain(ra.inputHash.slice(0, 16));
    expect(ra.evaluationId).toMatch(/^ev_[A-Za-z0-9_-]{22}$/);
    // Neither client can use the other's evaluation.
    expect((await b.prepareWorldOrder({ evaluationId: ra.evaluationId })).status).toBe("refused");
  });

  it("tickets get random ids; preparing again returns the same ticket; check works by that id", async () => {
    const h = hostedHandlers();
    const r = await h.evaluateWorldMarket({ ...WORLD, stakeUsd: 10 });
    if (!r.ok) throw new Error(r.reason);
    const p1 = await h.prepareWorldOrder({ evaluationId: r.evaluationId });
    const p2 = await h.prepareWorldOrder({ evaluationId: r.evaluationId });
    if (p1.status !== "prepared" || p2.status !== "prepared") throw new Error("not prepared");
    expect(p1.ticket.id).toMatch(/^wt_[A-Za-z0-9_-]{22}$/);
    expect(p2.ticket.id).toBe(p1.ticket.id);
    const c = await h.checkWorldOrder({ ticketId: p1.ticket.id, ...WORLD });
    expect(c.status).toBe("valid");
  });

  it("local mode keeps input-derived ids", async () => {
    const h = createHandlers(undefined, LEDGER, undefined, undefined, ref, () => NOW_MS, FEE_ENV);
    const r = await h.evaluateWorldMarket({ ...WORLD, stakeUsd: 10 });
    if (!r.ok) throw new Error(r.reason);
    expect(r.evaluationId).toBe(`ev_${r.inputHash.slice(0, 16)}`);
  });

  it("the evaluation store is bounded per client", async () => {
    const h = hostedHandlers();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await h.evaluateWorldMarket({ ...WORLD, stakeUsd: 10 + i });
      if (!r.ok) throw new Error(r.reason);
      ids.push(r.evaluationId);
    }
    expect(h.getEvaluation(ids[0] as string)).toBeUndefined();
    expect(h.getEvaluation(ids[3] as string)).toBeDefined();
  });

  it("with World live off, an idea id in prepare_ticket runs no scan", async () => {
    const scan = vi.fn(disabledScanSource);
    const h = createHandlers(scan, LEDGER, undefined, undefined, ref, () => NOW_MS, FEE_ENV);
    await expect(h.prepareTicket({ id: "anything" })).rejects.toThrow(WORLD_SCANS_DISABLED_REASON);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("a prepare refused for a full ticket store leaves no alias behind", async () => {
    const h = createHandlers(
      async () => {
        throw new Error("no scan");
      },
      LEDGER,
      undefined,
      undefined,
      ref,
      () => NOW_MS,
      FEE_ENV,
      disabledSportsReferenceSource,
      { idMode: "random", maxTickets: 1 },
    );
    const first = await h.evaluateWorldMarket({ ...WORLD, stakeUsd: 10 });
    const second = await h.evaluateWorldMarket({ ...WORLD, stakeUsd: 11 });
    if (!first.ok || !second.ok) throw new Error("evaluation failed");
    const p1 = await h.prepareWorldOrder({ evaluationId: first.evaluationId });
    expect(p1.status).toBe("prepared");
    const p2 = await h.prepareWorldOrder({ evaluationId: second.evaluationId });
    expect(p2.status).toBe("refused");
    // The refused prepare did not mark its evaluation used: it can be prepared once there is room.
    const again = await h.prepareWorldOrder({ evaluationId: second.evaluationId });
    expect(again.status).toBe("refused");
    if (again.status === "refused") expect(again.reason).toMatch(/too many open tickets/);
  });

  it("with Polymarket off, sports references make no request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const r = await disabledSportsReferenceSource({} as never);
    expect(r).toEqual({ ok: false, reason: POLYMARKET_DISABLED_REASON });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe("limits", () => {
  it("client budget, heavy-tool budget, then the shared per-tool budget", () => {
    const clock = { now: 0 };
    const now = () => clock.now;
    const global = createRateLimiter({ perMinute: 60, burst: 3 }, now);
    const mk = () =>
      createHostedLimiter({
        client: createRateLimiter({ perMinute: 60, burst: 2 }, now),
        heavy: createRateLimiter({ perMinute: 60, burst: 1 }, now),
        heavyTools: ["prepare_ticket"],
        global,
      });
    const a = mk();
    const b = mk();
    expect(a.take("prepare_ticket")).toBeNull();
    expect(a.take("prepare_ticket")).toMatch(/rate limited: prepare_ticket/);
    expect(a.take("list_ideas")).toMatch(/rate limited: all tools/);
    expect(b.take("list_ideas")).toBeNull();
    expect(b.take("list_ideas")).toBeNull();
    // Global list_ideas budget (3) is shared: a third client is refused as "server busy".
    expect(mk().take("list_ideas")).toBeNull();
    expect(mk().take("list_ideas")).toMatch(/^server busy/);
    clock.now += 60_000;
    expect(a.take("list_ideas")).toBeNull();
  });

  it("registry refuses new clients at capacity instead of evicting active ones; idle ones make room", () => {
    const clock = { now: 0 };
    const reg = new ClientRegistry<number>(2, 1000, () => clock.now);
    let made = 0;
    expect(reg.get("a", () => ++made)).toBe(1);
    expect(reg.get("b", () => ++made)).toBe(2);
    expect(reg.get("c", () => ++made)).toBeUndefined();
    expect(reg.get("a", () => ++made)).toBe(1);
    expect(reg.peek("c")).toBeUndefined();
    clock.now = 5000;
    expect(reg.get("d", () => ++made)).toBe(3);
    expect(reg.size).toBe(1);

    // Admission is rate-limited: a burst of new identities is refused before any eviction.
    const slow = new ClientRegistry<number>(
      100,
      1000,
      () => clock.now,
      createRateLimiter({ perMinute: 1, burst: 2 }, () => clock.now),
    );
    expect(slow.get("x1", () => 1)).toBe(1);
    expect(slow.get("x2", () => 2)).toBe(2);
    expect(slow.get("x3", () => 3)).toBeUndefined();
    expect(slow.get("x1", () => 9)).toBe(1);

    const gate = new ConcurrencyGate(1, 2);
    expect(gate.enter("x")).toBe(true);
    expect(gate.enter("x")).toBe(false);
    expect(gate.enter("y")).toBe(true);
    expect(gate.enter("z")).toBe(false);
    gate.leave("x");
    expect(gate.enter("z")).toBe(true);
    expect(gate.inFlight).toBe(2);
  });
});

describe("tool deadline", () => {
  it("a call past toolTimeoutMs returns an isError timeout and is reported", async () => {
    const outcomes: string[] = [];
    const hanging = { ...hostedHandlers(), ledgerSummary: () => new Promise<never>(() => {}) };
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(hanging, createRateLimiter(), {
      toolTimeoutMs: 30,
      onTool: (_t, o) => outcomes.push(o),
    }).connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    const r = await client.callTool({ name: "ledger_summary", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/timed out after 30 ms/);
    expect(outcomes).toEqual(["timeout"]);
  });
});

describe("request log", () => {
  it("writes fixed fields only, each constrained", () => {
    const line = formatLogLine(
      { kind: "http", client: "abc123", method: "POST", path: "/mcp?wallet=Secret", status: 200, ms: 12.4 },
      0,
    );
    expect(JSON.parse(line)).toEqual({
      t: "1970-01-01T00:00:00.000Z",
      kind: "http",
      client: "abc123",
      ms: 12,
      method: "POST",
      path: "other",
      status: 200,
    });
    expect(formatLogLine({ kind: "tool", client: "1.2.3.4", tool: "x y", ms: 1 }, 0)).not.toContain(
      "1.2.3.4",
    );
  });

  it("client tags are stable within a key period and never the IP", () => {
    const clock = { now: 0 };
    const tag = createClientTagger(1000, () => clock.now);
    const t1 = tag("203.0.113.9");
    expect(t1).toMatch(/^[0-9a-f]{16}$/);
    expect(tag("203.0.113.9")).toBe(t1);
    expect(tag("203.0.113.10")).not.toBe(t1);
    clock.now = 2000;
    expect(tag("203.0.113.9")).not.toBe(t1);
  });
});

// ---- Streamable HTTP end to end ----

const servers: { close: () => void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function start(over: Partial<HostedConfig> = {}, ipsSeen: string[] = []) {
  const lines: RequestLogEntry[] = [];
  const config: HostedConfig = {
    ...DEFAULT_HOSTED_CONFIG,
    port: 0,
    allowedHosts: ["127.0.0.1"],
    webUrl: "https://edgedesk.example",
    ...over,
  };
  const { server } = startHostedServer(config, {
    env: {},
    log: (e) => lines.push(e),
    makeHandlers: () => hostedHandlers(),
    tagger: (ip) => {
      ipsSeen.push(ip);
      return "c0ffee";
    },
  });
  await new Promise<void>((r) => server.once("listening", () => r()));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/mcp`, port, lines };
}

async function mcpClient(url: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return client;
}

function raw(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: opts.method ?? "POST",
        path: opts.path ?? "/mcp",
        headers: {
          host: "127.0.0.1",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...opts.headers,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]?.text ?? "";

describe("streamable HTTP entry", () => {
  it("serves the hosted tool set and a tool call over HTTP", async () => {
    const { url } = await start();
    const c = await mcpClient(url);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("evaluate_world_market");
    expect(names).not.toContain("record_world_fill");
    const r = await c.callTool({ name: "evaluate_world_market", arguments: { ...WORLD, stakeUsd: 10 } });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(text(r)).evaluationId).toMatch(/^ev_/);
    await c.close();
  });

  it("serves 2025-era clients statelessly from the same factory", async () => {
    const { port } = await start();
    const r = await raw(port, {
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "old", version: "0" },
        },
      }),
    });
    expect(r.status).toBe(200);
    expect(r.body).toContain("edge-desk");
  });

  it("health, unknown paths, Host, Origin and size are checked before MCP", async () => {
    const { port } = await start({ maxBodyBytes: 1024 });
    expect(await raw(port, { method: "GET", path: "/healthz" })).toEqual({ status: 200, body: "ok" });
    expect((await raw(port, { method: "GET", path: "/admin" })).status).toBe(404);
    expect((await raw(port, { headers: { host: "evil.example" }, body: "{}" })).status).toBe(403);
    expect((await raw(port, { headers: { origin: "https://evil.example" }, body: "{}" })).status).toBe(403);
    expect((await raw(port, { body: "x".repeat(2048) })).status).toBe(413);
    // Unsupported methods are answered, not thrown (TRACE used to crash the process).
    expect((await raw(port, { method: "TRACE" })).status).toBe(405);
    expect((await raw(port, { method: "GET", path: "/healthz" })).status).toBe(200);
  });

  it("rate-limits per client and logs tool calls without arguments", async () => {
    const wallet = "So11111111111111111111111111111111111111112";
    const { url, lines } = await start({ clientBurst: 1, clientPerMinute: 1 });
    const c = await mcpClient(url);
    const args = { wallet, positionsReadAt: new Date(NOW_MS).toISOString(), positions: [] };
    await c.callTool({ name: "world_book_exposure", arguments: args });
    const second = await c.callTool({ name: "world_book_exposure", arguments: args });
    expect(second.isError).toBe(true);
    expect(text(second)).toMatch(/rate limited/);
    await c.close();
    const logged = lines.map((l) => formatLogLine(l, 0)).join("\n");
    expect(logged).toContain('"tool":"world_book_exposure"');
    expect(logged).toContain('"outcome":"limited"');
    expect(logged).not.toContain(wallet);
    expect(logged).not.toContain("positionsReadAt");
  });

  it("trusts CF-Connecting-IP only when configured", async () => {
    const seen: string[] = [];
    const off = await start({}, seen);
    await raw(off.port, { method: "GET", path: "/healthz", headers: { "cf-connecting-ip": "198.51.100.7" } });
    expect(seen.at(-1)).not.toBe("198.51.100.7");
    const on = await start({ trustCloudflare: true }, seen);
    await raw(on.port, { method: "GET", path: "/healthz", headers: { "cf-connecting-ip": "198.51.100.7" } });
    expect(seen.at(-1)).toBe("198.51.100.7");
  });
});
