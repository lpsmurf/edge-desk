// HTTP integration test for the hosted server (spec 029 T008, SC-001/002/004): the SDK client over
// Streamable HTTP on an ephemeral port, both protocol eras, real token checks against a local RSA key
// pair. No network beyond 127.0.0.1.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PhoenixReference } from "@edge-desk/core";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createAuthKitVerifier } from "./auth.js";
import { createBlocklist } from "./blocklist.js";
import { createHandlers, type ReferenceSource } from "./handlers.js";
import { loadHostedConfig } from "./hosted-config.js";
import { BLOCKED_MESSAGE, createHostedApp, type HostedApp } from "./http.js";
import { createRequestLogger } from "./request-log.js";
import { createUsageStore, type UsageStore } from "./usage-store.js";

const ISSUER = "https://auth.example.test";
const META = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/oauth2/authorize`,
  token_endpoint: `${ISSUER}/oauth2/token`,
  registration_endpoint: `${ISSUER}/oauth2/register`,
  jwks_uri: `${ISSUER}/oauth2/jwks`,
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
};

const fx = (name: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../packages/venue-world/fixtures/mcp/${name}.json`, import.meta.url)),
      "utf8",
    ),
  );
const NOW_MS = 1796313710 * 1000;
const worldInput = () => ({
  market: fx("WXBTC60M-26DEC031600-60.market"),
  orderbook: fx("WXBTC60M-26DEC031600-60.orderbook"),
  read_at: new Date(NOW_MS - 1000).toISOString(),
  stakeUsd: 10,
});
const ref: ReferenceSource = async () =>
  ({ spotUsd: 54300, sigmaAnnual: 0.6, readAtMs: NOW_MS - 1000, source: "fake Phoenix" }) as PhoenixReference;

let privateKey: CryptoKey;
let jwk: JWK;
beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" };
});

interface Running {
  url: URL;
  port: number;
  app: HostedApp;
  logs: string[];
  dir: string;
  server: Server;
  usage: UsageStore;
}
const running: Running[] = [];

async function start(env: Record<string, string> = {}): Promise<Running> {
  const dir = mkdtempSync(join(tmpdir(), "edge-http-"));
  let app: HostedApp | undefined;
  const server = createHttpServer((req, res) => {
    void app?.handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const loaded = loadHostedConfig(
    {
      EDGE_MCP_PUBLIC_HOST: "127.0.0.1",
      EDGE_MCP_ALLOW_DIRECT: "1",
      EDGE_DESK_URL: "https://edgedesk.example.test",
      EDGE_MCP_RESOURCE_URL: `http://127.0.0.1:${port}/mcp`,
      EDGE_AUTHKIT_ISSUER: ISSUER,
      EDGE_MCP_USAGE_DIR: join(dir, "usage"),
      EDGE_MCP_BLOCKLIST_FILE: join(dir, "blocked.json"),
      ...env,
    },
    dir,
  );
  if (!loaded.ok) throw new Error(loaded.errors.join("; "));
  const config = loaded.config;
  const logs: string[] = [];
  const usage = createUsageStore({ dir: config.usageDir, retentionDays: 90 });
  app = createHostedApp({
    config,
    metadata: { current: () => META },
    verifier: createAuthKitVerifier({
      issuer: ISSUER,
      resource: config.resourceUrl,
      keys: createLocalJWKSet({ keys: [jwk] }),
    }),
    usage,
    blocklist: createBlocklist(config.blocklistFile, { checkEveryMs: 0 }),
    logger: createRequestLogger((l) => logs.push(l)),
    makeHandlers: (budget) =>
      createHandlers(
        async () => {
          throw new Error("no scan");
        },
        () => ({ calibration: join(dir, "none.jsonl"), paper: join(dir, "none2.jsonl") }),
        undefined,
        undefined,
        ref,
        () => NOW_MS,
        { EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0.01" },
        undefined,
        {
          idMode: "random",
          maxEvaluations: 50,
          maxTickets: 20,
          polymarketEnabled: false,
          calibrationOnly: true,
          maxEntryBytes: config.limits.maxEntryBytes,
          budget,
        },
      ),
  });
  const r = { url: config.resourceUrl, port, app, logs, dir, server, usage };
  running.push(r);
  return r;
}

afterEach(async () => {
  for (const r of running.splice(0)) {
    await r.app.close();
    r.server.closeAllConnections();
    await new Promise((resolve) => r.server.close(resolve));
    rmSync(r.dir, { recursive: true, force: true });
  }
});

async function token(sub = "user_alice", over: Record<string, unknown> = {}, expSec?: number) {
  const nowSec = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: ISSUER, sub, aud: running.at(-1)?.url.href, client_id: "client_test", ...over })
    .setProtectedHeader({ alg: "RS256", kid: "k1", typ: "at+jwt" })
    .setIssuedAt(nowSec)
    .setExpirationTime(expSec ?? nowSec + 300)
    .sign(privateKey);
}

async function connect(r: Running, bearer: string, era: "modern" | "legacy" = "modern") {
  const transport = new StreamableHTTPClientTransport(r.url, {
    requestInit: { headers: { authorization: `Bearer ${bearer}` } },
  });
  // The client defaults to the 2025 handshake; pin 2026-07-28 for the modern era (no fallback).
  const client = new Client(
    { name: "test", version: "0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
  await client.connect(transport, era === "legacy" ? { prior: { kind: "legacy" } } : {});
  expect(client.getNegotiatedProtocolVersion()).toBe(era === "modern" ? "2026-07-28" : "2025-11-25");
  return client;
}

/** A raw request with full control over headers (Host, Origin) and body. */
function raw(
  r: Running,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: r.port,
        method: opts.method ?? "POST",
        path: opts.path ?? "/mcp",
        headers: {
          host: `127.0.0.1:${r.port}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...opts.headers,
        },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]?.text ?? "";
const PING = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
const HOSTED_TOOLS = [
  "check_world_order",
  "evaluate_world_market",
  "ledger_summary",
  "open_order_in_wallet",
  "prepare_ticket",
  "prepare_world_order",
  "suggest_world_quotes",
  "world_book_exposure",
];

describe("hosted HTTP server: discovery and authentication", () => {
  it("healthz says ok and nothing else; unknown paths are 404", async () => {
    const r = await start();
    const h = await raw(r, { method: "GET", path: "/healthz" });
    expect(h.status).toBe(200);
    expect(h.body).toBe("ok");
    expect((await raw(r, { method: "GET", path: "/admin" })).status).toBe(404);
    expect((await raw(r, { method: "POST", path: "/mcp/x", body: PING })).status).toBe(404);
  });

  it("no token → 401 with the resource_metadata challenge", async () => {
    const r = await start();
    const res = await raw(r, { body: PING });
    expect(res.status).toBe(401);
    expect(String(res.headers["www-authenticate"])).toContain(
      `resource_metadata="http://127.0.0.1:${r.port}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("serves RFC 9728 metadata naming AuthKit, and the AS metadata mirror", async () => {
    const r = await start();
    const prm = await raw(r, { method: "GET", path: "/.well-known/oauth-protected-resource/mcp" });
    expect(prm.status).toBe(200);
    const doc = JSON.parse(prm.body) as { resource: string; authorization_servers: string[] };
    expect(doc.resource).toBe(r.url.href);
    expect(doc.authorization_servers[0]?.replace(/\/$/, "")).toBe(ISSUER);
    const as = await raw(r, { method: "GET", path: "/.well-known/oauth-authorization-server" });
    expect(JSON.parse(as.body).issuer).toBe(ISSUER);
  });

  it("wrong audience, expired and garbage tokens → 401", async () => {
    const r = await start();
    const nowSec = Math.floor(Date.now() / 1000);
    for (const t of [
      await token("user_alice", { aud: "https://other.example.test/mcp" }),
      await token("user_alice", {}, nowSec - 60),
      "garbage",
    ]) {
      const res = await raw(r, { body: PING, headers: { authorization: `Bearer ${t}` } });
      expect(res.status).toBe(401);
    }
  });

  it("Host and Origin checks refuse before anything else", async () => {
    const r = await start({ EDGE_MCP_ALLOWED_ORIGINS: "https://edgedesk.hfsp.cloud" });
    const t = await token();
    const host = await raw(r, {
      body: PING,
      headers: { host: "evil.example.test", authorization: `Bearer ${t}` },
    });
    expect(host.status).toBe(403);
    const origin = await raw(r, {
      body: PING,
      headers: { origin: "https://evil.example.test", authorization: `Bearer ${t}` },
    });
    expect(origin.status).toBe(403);
    const allowed = await raw(r, { body: PING, headers: { origin: "https://edgedesk.hfsp.cloud" } });
    expect(allowed.status).toBe(401);
  });

  it("pre-auth IP bucket answers 429", async () => {
    const r = await start({ EDGE_MCP_IP_PER_MIN: "2" });
    expect((await raw(r, { body: PING })).status).toBe(401);
    expect((await raw(r, { body: PING })).status).toBe(401);
    const third = await raw(r, { body: PING });
    expect(third.status).toBe(429);
    expect(third.headers["retry-after"]).toBe("60");
  });

  it("a blocked user gets 403 before any tool runs; unblocking applies immediately", async () => {
    const r = await start();
    writeFileSync(join(r.dir, "blocked.json"), JSON.stringify(["user_mallory"]));
    const t = await token("user_mallory");
    const res = await raw(r, { body: PING, headers: { authorization: `Bearer ${t}` } });
    expect(res.status).toBe(403);
    expect(res.body).toBe(BLOCKED_MESSAGE);
    writeFileSync(join(r.dir, "blocked.json"), "[]");
    const c = await connect(r, t);
    expect((await c.listTools()).tools.length).toBeGreaterThan(0);
    await c.close();
  });

  it("413 for a body over the limit (with a valid token)", async () => {
    const r = await start({ EDGE_MCP_MAX_BODY_BYTES: "2048" });
    const t = await token();
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(4096) } });
    const res = await raw(r, { body: big, headers: { authorization: `Bearer ${t}` } });
    expect(res.status).toBe(413);
  });
});

describe("hosted HTTP server: tools", () => {
  it("SC-001: lists the hosted tool set and calls a tool in both protocol eras", async () => {
    const r = await start();
    const t = await token();
    for (const era of ["modern", "legacy"] as const) {
      const c = await connect(r, t, era);
      const { tools } = await c.listTools();
      expect(tools.map((x) => x.name).sort()).toEqual(HOSTED_TOOLS);
      for (const x of tools)
        expect(x.description).toMatch(/shared public server; never paste a key or seed phrase/);
      const res = await c.callTool({
        name: "open_order_in_wallet",
        arguments: { symbol: "SOL", side: "buy", baseUnits: 1 },
      });
      expect(res.isError).toBeFalsy();
      expect(JSON.parse(text(res)).url).toMatch(/^https?:\/\//);
      await c.close();
    }
  });

  it("per-user limits: isError rate limited for one user, others unaffected; daily cap", async () => {
    const r = await start({
      EDGE_MCP_USER_BURST: "2",
      EDGE_MCP_USER_PER_MIN: "1",
      EDGE_MCP_USER_DAILY_CAP: "3",
    });
    const alice = await connect(r, await token("user_alice"));
    const call = (c: Client) => c.callTool({ name: "ledger_summary", arguments: {} });
    expect((await call(alice)).isError).toBeFalsy();
    expect((await call(alice)).isError).toBeFalsy();
    const limited = await call(alice);
    expect(limited.isError).toBe(true);
    expect(text(limited)).toMatch(/rate limited: 1 tool calls per minute, resets at /);
    const bob = await connect(r, await token("user_bob"));
    expect((await call(bob)).isError).toBeFalsy();
    expect((await call(bob)).isError).toBeFalsy();
    await alice.close();
    await bob.close();

    const r2 = await start({ EDGE_MCP_USER_DAILY_CAP: "2" });
    const carol = await connect(r2, await token("user_carol"));
    await call(carol);
    await call(carol);
    const capped = await call(carol);
    expect(text(capped)).toMatch(
      /rate limited: daily cap of 2 tool calls, resets at \d{4}-\d{2}-\d{2}T00:00:00.000Z/,
    );
    await carol.close();
  });

  it("SC-002: two users evaluating identical inputs get different IDs and cannot use each other's", async () => {
    const r = await start();
    const alice = await connect(r, await token("user_alice"));
    const bob = await connect(r, await token("user_bob"));
    const ev = async (c: Client) =>
      JSON.parse(text(await c.callTool({ name: "evaluate_world_market", arguments: worldInput() }))) as {
        ok: boolean;
        evaluationId: string;
        inputHash: string;
      };
    const a = await ev(alice);
    const b = await ev(bob);
    expect(a.ok && b.ok).toBe(true);
    expect(a.evaluationId).not.toBe(b.evaluationId);
    expect(a.inputHash).toBe(b.inputHash);
    const stolen = JSON.parse(
      text(await bob.callTool({ name: "prepare_world_order", arguments: { evaluationId: a.evaluationId } })),
    );
    expect(stolen.status).toBe("refused");
    const own = JSON.parse(
      text(
        await alice.callTool({ name: "prepare_world_order", arguments: { evaluationId: a.evaluationId } }),
      ),
    );
    expect(own.status).toBe("prepared");
    const check = JSON.parse(
      text(
        await bob.callTool({
          name: "check_world_order",
          arguments: { ticketId: own.ticket.id, ...worldInput(), stakeUsd: undefined },
        }),
      ),
    );
    expect(check.reason).toMatch(/unknown ticket/);
    await alice.close();
    await bob.close();
  });

  it("SC-004: no argument value, wallet address, token or body fragment reaches the log", async () => {
    const r = await start();
    const bearer = await token("user_alice");
    const c = await connect(r, bearer);
    const WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
    const NOTE = "secret-note-7Q2";
    await c.callTool({
      name: "world_book_exposure",
      arguments: { wallet: WALLET, positionsReadAt: new Date().toISOString(), positions: [] },
    });
    await c.callTool({
      name: "prepare_ticket",
      arguments: { phoenix: { symbol: "SOL", side: "buy", baseUnits: 1, authority: WALLET } },
    });
    await c.callTool({
      name: "open_order_in_wallet",
      arguments: { symbol: "SOL", side: "buy", baseUnits: 3, note: NOTE },
    });
    await c.callTool({ name: "evaluate_world_market", arguments: worldInput() });
    await c.close();
    await raw(r, {
      body: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"x","arguments":{"k":"${NOTE}"}}}`,
    });
    // A malformed body with a wallet-like string, from a signed-in user: the SDK's JSON SyntaxError
    // quotes the body, so only a fixed category may reach the log.
    const LEAK = "7vYzQ2c1n1pHj5xKa3wSzt3cG8BqfRZ6mXJb2HsW9uLd";
    const bad = await raw(r, {
      body: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"wallet":"${LEAK}"`,
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(r.logs.join("\n")).not.toContain(LEAK);
    for (const l of r.logs) {
      const e = (JSON.parse(l) as { error?: string }).error;
      if (e !== undefined) expect(e).toMatch(/^[a-z-]+$/);
    }
    const all = r.logs.join("\n");
    expect(r.logs.length).toBeGreaterThan(4);
    for (const secret of [WALLET, NOTE, bearer, "user_alice", "127.0.0.1", "WXBTC60M", "Bearer"]) {
      expect(all).not.toContain(secret);
    }
    const toolLines = r.logs.map((l) => JSON.parse(l) as { tools?: string[] }).flatMap((l) => l.tools ?? []);
    expect(toolLines).toEqual(
      expect.arrayContaining([
        "world_book_exposure",
        "prepare_ticket",
        "open_order_in_wallet",
        "evaluate_world_market",
      ]),
    );
  });

  it("records usage per user and tool, without arguments", async () => {
    const r = await start();
    const c = await connect(r, await token("user_dave"));
    await c.callTool({ name: "ledger_summary", arguments: {} });
    await c.callTool({ name: "prepare_world_order", arguments: { evaluationId: "ev_unknown" } });
    await c.close();
    expect(r.usage.callsToday("user_dave")).toBe(2);
    await r.usage.flush();
    const file = readFileSync(join(r.dir, "usage", `${new Date().toISOString().slice(0, 10)}.json`), "utf8");
    expect(JSON.parse(file).users.user_dave.ledger_summary).toEqual({ calls: 1, errors: 0, limited: 0 });
    expect(file).not.toContain("ev_unknown");
  });

  it("the HTTP entry never registers record_world_fill, even with World live on", async () => {
    const r = await start({ EDGE_HOSTED_WORLD_LIVE: "1", WORLD_API_KEY: "test-key-not-real" });
    expect(r.app.policy.profile).toBe("hosted");
    expect(r.app.policy.tools.has("record_world_fill")).toBe(false);
    const c = await connect(r, await token());
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("list_ideas");
    expect(names).not.toContain("record_world_fill");
    await c.close();
  });

  it("listing tools never creates a per-user store; only a tool call does", async () => {
    const r = await start();
    for (const sub of ["user_f1", "user_f2", "user_f3"]) {
      const c = await connect(r, await token(sub));
      await c.listTools();
      await c.close();
    }
    expect(r.app.stats().users).toBe(0);
    const c = await connect(r, await token("user_real"));
    await c.callTool({ name: "evaluate_world_market", arguments: worldInput() });
    await c.close();
    expect(r.app.stats().users).toBe(1);
    expect(r.app.stats().retainedBytes).toBeGreaterThan(0);
  });

  it("refuses subscriptions/listen (no change feeds on the hosted server)", async () => {
    const r = await start();
    const c = await connect(r, await token());
    await expect(c.listen({ toolsListChanged: true })).rejects.toThrow("Subscription limit reached");
    // The refusal holds no slot: normal calls still work.
    expect((await c.listTools()).tools.length).toBeGreaterThan(0);
    // Logged as an expected refusal, not as a handler error.
    expect(r.logs.some((l) => l.includes('"listen-refused"'))).toBe(true);
    expect(r.logs.some((l) => l.includes("mcp-handler-error"))).toBe(false);
    await c.close();
  });
});
