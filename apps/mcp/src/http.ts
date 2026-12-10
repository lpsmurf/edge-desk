// Hosted MCP server over Streamable HTTP (spec 029). Same tools and engine as the stdio entry; the hosted
// profile exposes only the tools that are safe on a shared public server. No tool signs or submits.
// Run: EDGE_MCP_ALLOWED_HOSTS=mcp.example.com node apps/mcp/dist/http.js
import { realpathSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import { createMcpHandler, type McpHttpHandler, type McpRequestContext } from "@modelcontextprotocol/server";
import { ClientRegistry, ConcurrencyGate, createHostedLimiter } from "./client-limit.js";
import { loadLocalEnvAtStartup } from "./env-file.js";
import {
  createHandlers,
  defaultSource,
  defaultSportsReferenceSource,
  disabledScanSource,
  disabledSportsReferenceSource,
  type Handlers,
  type SportsReferenceSource,
} from "./handlers.js";
import { HEAVY_TOOLS, type HostedConfig, hostedConfigFromEnv } from "./hosted-config.js";
import { createRateLimiter, type RateLimiter } from "./rate-limit.js";
import { createClientTagger, createRequestLog, type RequestLogEntry } from "./request-log.js";
import { createServer } from "./server.js";
import { hostedPolicy, type ToolPolicy } from "./tool-policy.js";

/** Set by this server only (any incoming copy is dropped): carries the client tag to the factory. */
const CLIENT_HEADER = "x-edge-desk-client";

export interface HostedDeps {
  env?: Record<string, string | undefined>;
  log?: (e: RequestLogEntry) => void;
  /** Per-client handlers; tests inject fakes. Defaults to createHandlers with hosted options. */
  makeHandlers?: (
    config: HostedConfig,
    sportsReference: SportsReferenceSource,
    worldLive: boolean,
  ) => Handlers;
  sportsReference?: SportsReferenceSource;
  tagger?: (ip: string) => string;
}

export interface HostedApp {
  listener: (req: IncomingMessage, res: ServerResponse) => void;
  handler: McpHttpHandler;
  policy: ToolPolicy;
}

const hostOnly = (host: string | undefined): string =>
  (host ?? "")
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/^\[(.*)\]$/, "$1");

function clientIp(req: IncomingMessage, trustCloudflare: boolean): string {
  if (trustCloudflare) {
    const cf = req.headers["cf-connecting-ip"];
    const v = typeof cf === "string" ? cf.trim() : "";
    if (isIP(v) !== 0) return v;
  }
  return req.socket.remoteAddress ?? "unknown";
}

function plain(res: ServerResponse, status: number, text: string, extra: Record<string, string> = {}) {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    ...extra,
  });
  res.end(text);
}

/** Methods the MCP endpoint answers; anything else gets 405 before a Request is built (TRACE would throw). */
const MCP_METHODS = new Set(["POST", "GET", "DELETE"]);

const defaultMakeHandlers = (
  config: HostedConfig,
  sportsReference: SportsReferenceSource,
  worldLive: boolean,
): Handlers =>
  createHandlers(
    // World live off: no scan runs at all, so an idea id passed to prepare_ticket cannot spend the key.
    worldLive ? defaultSource : disabledScanSource,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    sportsReference,
    {
      idMode: "random",
      maxEvaluations: config.maxEvaluations,
      maxTickets: config.maxTickets,
      paperLedger: false,
    },
  );

export function createHostedApp(config: HostedConfig, deps: HostedDeps = {}): HostedApp {
  const env = deps.env ?? process.env;
  const log = deps.log ?? createRequestLog();
  const tag = deps.tagger ?? createClientTagger();
  const sportsReference =
    deps.sportsReference ??
    (config.polymarketEnabled ? defaultSportsReferenceSource : disabledSportsReferenceSource);
  const makeHandlers = deps.makeHandlers ?? defaultMakeHandlers;
  const worldLive = config.worldLive && (env.WORLD_API_KEY ?? "").trim() !== "";
  const policy = hostedPolicy({
    worldLive: config.worldLive,
    hasWorldKey: worldLive,
    // Without an https web app URL the hand-off link would point at localhost: keep the tool off.
    disabledTools:
      config.webUrl === undefined ? [...config.disabledTools, "open_order_in_wallet"] : config.disabledTools,
  });

  const global = createRateLimiter({ perMinute: config.globalPerMinute, burst: config.globalBurst });
  const clients = new ClientRegistry<{ handlers: Handlers; limiter: RateLimiter }>(
    config.maxClients,
    config.clientIdleMs,
    Date.now,
    createRateLimiter({ perMinute: config.newClientsPerMinute, burst: config.newClientsBurst }),
  );
  const newClientState = () => ({
    handlers: makeHandlers(config, sportsReference, worldLive),
    limiter: createHostedLimiter({
      client: createRateLimiter({ perMinute: config.clientPerMinute, burst: config.clientBurst }),
      heavy: createRateLimiter({ perMinute: config.heavyPerMinute, burst: config.heavyBurst }),
      heavyTools: HEAVY_TOOLS,
      global,
    }),
  });
  const gate = new ConcurrencyGate(config.clientConcurrency, config.globalConcurrency);

  const factory = (ctx: McpRequestContext) => {
    const client = ctx.requestInfo?.headers.get(CLIENT_HEADER) ?? "unknown";
    // The listener admitted this client before dispatch; if it was dropped meanwhile, a throwaway state
    // is used rather than anyone else's.
    const state = clients.peek(client) ?? newClientState();
    return createServer(state.handlers, state.limiter, {
      policy,
      toolTimeoutMs: config.toolTimeoutMs,
      onTool: (tool, outcome, ms) => log({ kind: "tool", client, tool, outcome, ms }),
    });
  };

  const handler = createMcpHandler(factory, {
    legacy: "stateless",
    maxRequestBodySize: config.maxBodyBytes,
    maxSubscriptions: 16,
    // Error objects can quote request content: report only that one happened.
    onerror: (err) => process.stderr.write(`edge-desk mcp http: ${err.name}\n`),
  });

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now();
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const client = tag(clientIp(req, config.trustCloudflare));
    const done = (status: number) =>
      log({ kind: "http", client, method: req.method ?? "", path, status, ms: Date.now() - started });

    if (path === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
      plain(res, 200, "ok");
      return done(200);
    }
    if (path !== "/mcp") {
      plain(res, 404, "not found");
      return done(404);
    }
    if (!MCP_METHODS.has(req.method ?? "")) {
      plain(res, 405, "method not allowed", { allow: "POST, GET, DELETE" });
      return done(405);
    }
    if (!config.allowedHosts.includes(hostOnly(req.headers.host))) {
      plain(res, 403, "host not allowed");
      return done(403);
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !config.allowedOrigins.includes(origin.trim().toLowerCase())) {
      plain(res, 403, "origin not allowed");
      return done(403);
    }
    const length = Number(req.headers["content-length"] ?? "0");
    if (Number.isFinite(length) && length > config.maxBodyBytes) {
      plain(res, 413, "request too large");
      return done(413);
    }
    if (clients.get(client, newClientState) === undefined) {
      plain(res, 503, "server at capacity for new clients: retry shortly", { "retry-after": "10" });
      return done(503);
    }
    if (!gate.enter(client)) {
      plain(res, 429, "too many requests in flight", { "retry-after": "1" });
      return done(429);
    }

    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (k === CLIENT_HEADER || v === undefined) continue;
      headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    }
    headers.set(CLIENT_HEADER, client);
    const hasBody = req.method === "POST";
    let status = 500;
    // From building the Request on, everything runs inside the promise chain: a throw answers 500 and the
    // concurrency slot is always released; nothing can crash the process.
    Promise.resolve()
      .then(() =>
        handler.fetch(
          new Request(`https://${hostOnly(req.headers.host)}/mcp`, {
            method: req.method ?? "POST",
            headers,
            signal: abort.signal,
            ...(hasBody ? { body: Readable.toWeb(req), duplex: "half" } : {}),
          } as RequestInit),
        ),
      )
      .then(async (response) => {
        status = response.status;
        const out: Record<string, string> = {};
        response.headers.forEach((v, k) => {
          out[k] = v;
        });
        res.writeHead(response.status, out);
        if (response.body === null) return void res.end();
        await new Promise<void>((resolve) => {
          const body = Readable.fromWeb(response.body as unknown as NodeReadableStream);
          body.on("error", () => resolve());
          res.on("close", () => resolve());
          body.pipe(res);
        });
      })
      .catch(() => {
        status = 500;
        if (!res.headersSent) plain(res, 500, "internal error");
        else res.end();
      })
      .finally(() => {
        gate.leave(client);
        done(status);
      });
  };

  return { listener, handler, policy };
}

export function startHostedServer(
  config: HostedConfig,
  deps: HostedDeps = {},
): { server: Server; app: HostedApp } {
  const app = createHostedApp(config, deps);
  const server = createHttpServer(app.listener);
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.listen(config.port, config.bindHost);
  return { server, app };
}

const isMain =
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // Settings only; secrets come from the host's secret store (or the Keychain on macOS).
  loadLocalEnvAtStartup();
  const config = hostedConfigFromEnv(process.env);
  const { server, app } = startHostedServer(config);
  const tools = Object.keys((await import("./tool-policy.js")).TOOL_POLICY).filter((t) =>
    app.policy.allows(t),
  );
  process.stderr.write(
    `edge-desk hosted MCP on http://${config.bindHost}:${config.port}/mcp for ${config.allowedHosts.join(", ")}; ` +
      `tools: ${tools.join(", ")}; polymarket ${config.polymarketEnabled ? "on" : "off"}\n`,
  );
  const stop = () => {
    server.close(() => void app.handler.close().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
