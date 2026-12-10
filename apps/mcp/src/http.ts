#!/usr/bin/env node
// Hosted MCP server over Streamable HTTP (spec 029). Run: node apps/mcp/dist/http.js
// Same createServer and handlers as stdio, with the hosted tool policy. Binds 127.0.0.1 only; public
// traffic arrives through Cloudflare. Every /mcp request needs a WorkOS AuthKit access token.
// Prepares tickets; never signs, never submits, never holds a key.
import { realpathSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { fileURLToPath } from "node:url";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  type AuthInfo,
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  type OAuthMetadata,
  type OAuthTokenVerifier,
  oauthMetadataResponse,
  requireBearerAuth,
  validateHostHeader,
  validateOriginHeader,
} from "@modelcontextprotocol/server";
import type { JWTVerifyGetKey } from "jose";
import {
  createAuthKitVerifier,
  type MetadataSource,
  remoteKeys,
  startMetadataSource,
  userIdOf,
} from "./auth.js";
import { type Blocklist, createBlocklist, readBlocklist } from "./blocklist.js";
import { createIpLimiter, createUserLimits } from "./client-limit.js";
import { loadLocalEnvAtStartup, REPO_ROOT } from "./env-file.js";
import {
  createHandlers,
  defaultLedgerPaths,
  defaultPhoenixBuilder,
  defaultReferenceSource,
  defaultSource,
  defaultSportsReferenceSource,
  type Handlers,
  type ScanSource,
  ticketLimitsFromEnv,
} from "./handlers.js";
import { type HostedConfig, loadHostedConfig } from "./hosted-config.js";
import { cachedReferenceSource } from "./reference-cache.js";
import { createRequestLogger, type RequestLogger } from "./request-log.js";
import { createServer } from "./server.js";
import { hostedPolicy, type ToolPolicy, toolsFor } from "./tool-policy.js";
import { createUsageStore, type UsageStore } from "./usage-store.js";

export const USAGE_FLUSH_MS = 60_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const HEADERS_TIMEOUT_MS = 10_000;
export const MAX_SUBSCRIPTIONS = 16;
export const BLOCKED_MESSAGE =
  "This account is blocked from the Edge Desk hosted server. Contact info@hfsp.xyz if you think this is a mistake.";
export const WORLD_LIVE_OFF =
  "World live ideas are off on this server (they would use Edge Desk's World API key)";

export interface HostedAppDeps {
  config: HostedConfig;
  /** AuthKit authorization server metadata (served to clients for discovery). */
  metadata: Pick<MetadataSource, "current">;
  verifier: OAuthTokenVerifier;
  usage: UsageStore;
  blocklist: Blocklist;
  logger: RequestLogger;
  /** Builds one user's handlers (stores per user: no user can read, use or evict another's IDs). */
  makeHandlers: () => Handlers;
  clock?: () => number;
}

export interface HostedApp {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** The tool policy the server registers. */
  policy: ToolPolicy;
  close(): Promise<void>;
}

/** One handlers instance per user, least recently active evicted beyond maxUsers. */
export function createHandlerPool(maxUsers: number, make: () => Handlers) {
  const pool = new Map<string, Handlers>();
  return {
    get(sub: string): Handlers {
      let h = pool.get(sub);
      if (h) pool.delete(sub);
      else h = make();
      pool.set(sub, h);
      for (const k of pool.keys()) {
        if (pool.size <= maxUsers) break;
        pool.delete(k);
      }
      return h;
    },
    get size() {
      return pool.size;
    },
  };
}

/** Per-request log context, carried to the server factory inside AuthInfo.extra (never serialized). */
interface RequestNote {
  tools: string[];
}

const text = (res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}) => {
  if (res.headersSent) return;
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(body);
};

async function sendResponse(res: ServerResponse, r: Response): Promise<void> {
  const headers: Record<string, string> = {};
  r.headers.forEach((v, k) => {
    headers[k] = v;
  });
  res.writeHead(r.status, headers);
  res.end(Buffer.from(await r.arrayBuffer()));
}

const header = (req: IncomingMessage, name: string): string | undefined => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

export function createHostedApp(deps: HostedAppDeps): HostedApp {
  const { config, logger } = deps;
  const clock = deps.clock ?? Date.now;
  const limits = config.limits;
  const policy =
    config.profile === "hosted"
      ? hostedPolicy({
          worldLive: config.worldLive,
          disabledTools: config.disabledTools,
          deadlineMs: limits.toolDeadlineMs,
        })
      : { profile: "local" as const, tools: toolsFor("local"), descriptionSuffix: "" };
  const resourceUrl = config.resourceUrl;
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);
  const resourcePath = resourceUrl.pathname;
  const gate = requireBearerAuth({
    verifier: deps.verifier,
    requiredScopes: [],
    expectedResource: resourceUrl,
    resourceMetadataUrl,
  });
  const ipLimiter = createIpLimiter(limits.ipPerMinute, clock);
  const userLimits = createUserLimits(limits, deps.usage, clock);
  const handlers = createHandlerPool(limits.maxUsers, deps.makeHandlers);

  const mcp = createMcpHandler(
    (ctx) => {
      const sub = userIdOf(ctx.authInfo);
      // The gate runs before every request; without a verified user there is no server to build.
      if (sub === null) throw new Error("unauthenticated request reached the MCP handler");
      const note = ctx.authInfo?.extra?.requestNote as RequestNote | undefined;
      return createServer(
        handlers.get(sub),
        userLimits.forUser(sub, (tool) => note?.tools.push(tool)),
        policy,
      );
    },
    {
      legacy: "stateless",
      maxRequestBodySize: limits.maxBodyBytes,
      maxSubscriptions: MAX_SUBSCRIPTIONS,
      onerror: (err) => logger.error(err.message),
    },
  );
  const nodeHandler = toNodeHandler(mcp, {
    maxRequestBodySize: limits.maxBodyBytes,
    onerror: (err) => logger.error(err.message),
  });

  const clientIp = (req: IncomingMessage): string => {
    if (config.trustCloudflare) {
      const cf = header(req, "cf-connecting-ip")?.trim();
      if (cf) return cf;
    }
    return req.socket.remoteAddress ?? "";
  };

  async function route(req: IncomingMessage, res: ServerResponse, ip: string, note: RequestNote) {
    const method = req.method ?? "GET";
    const path = (req.url ?? "/").split("?")[0] ?? "/";

    if (path === "/healthz") {
      if (method !== "GET" && method !== "HEAD")
        return text(res, 405, "method not allowed", { allow: "GET, HEAD" });
      return text(res, 200, "ok");
    }

    // DNS-rebinding and cross-site protection: the Host must be ours, a browser Origin must be allowed.
    const host = validateHostHeader(header(req, "host"), [config.publicHost]);
    if (!host.ok) return text(res, 403, "forbidden: host not allowed");

    const wellKnown = path.startsWith("/.well-known/");
    if (path !== resourcePath && !wellKnown) return text(res, 404, "not found");

    if (ipLimiter.take(ip) !== null) {
      return text(res, 429, "rate limited: too many requests from this address", { "retry-after": "60" });
    }

    if (wellKnown) {
      const metaRequest = new Request(new URL(path, resourceUrl.origin), { method });
      const r = oauthMetadataResponse(metaRequest, {
        oauthMetadata: deps.metadata.current() as unknown as OAuthMetadata,
        resourceServerUrl: resourceUrl,
        resourceName: "Edge Desk",
        scopesSupported: [],
        dangerouslyAllowInsecureIssuerUrl: resourceUrl.protocol === "http:",
      });
      return r ? sendResponse(res, r) : text(res, 404, "not found");
    }

    const origin = validateOriginHeader(header(req, "origin"), [...config.allowedOrigins]);
    if (!origin.ok) return text(res, 403, "forbidden: origin not allowed");

    // Authentication first: only the Authorization header is read before the token is verified.
    const authorization = header(req, "authorization");
    const auth = await gate(
      new Request(resourceUrl, {
        method: "POST",
        headers: authorization === undefined ? {} : { authorization },
      }),
    );
    if (auth instanceof Response) return sendResponse(res, auth);
    const sub = userIdOf(auth);
    if (sub === null) return text(res, 401, "unauthorized");

    if (deps.blocklist.isBlocked(sub)) return text(res, 403, BLOCKED_MESSAGE);

    const declared = Number(header(req, "content-length") ?? "0");
    if (Number.isFinite(declared) && declared > limits.maxBodyBytes) {
      return text(res, 413, "request body too large");
    }

    const slot = userLimits.acquire(sub);
    if (slot === "global") return text(res, 503, "server busy: try again shortly", { "retry-after": "5" });
    if (slot === "user") {
      return text(res, 429, `rate limited: ${limits.userMaxInFlight} requests in flight per user`, {
        "retry-after": "1",
      });
    }
    try {
      const authInfo: AuthInfo = { ...auth, extra: { ...auth.extra, requestNote: note } };
      (req as IncomingMessage & { auth?: AuthInfo }).auth = authInfo;
      await nodeHandler(req as Parameters<typeof nodeHandler>[0], res);
    } finally {
      userLimits.release(sub);
    }
  }

  return {
    policy,
    async handle(req, res) {
      const startMs = clock();
      const ip = clientIp(req);
      const note: RequestNote = { tools: [] };
      let logged = false;
      const log = () => {
        if (logged) return;
        logged = true;
        logger.request({
          method: req.method ?? "",
          path: req.url ?? "",
          status: res.statusCode,
          durationMs: clock() - startMs,
          tools: note.tools,
          ip,
        });
      };
      res.on("finish", log);
      res.on("close", log);
      try {
        await route(req, res, ip, note);
      } catch (err) {
        logger.error(err instanceof Error ? err.message : String(err));
        text(res, 500, "internal error");
      }
    },
    close: () => mcp.close(),
  };
}

/** Listens on 127.0.0.1 (FR-004) with the request/header timeouts from FR-008. */
export function listen(app: HostedApp, port: number, bindHost = "127.0.0.1"): Promise<Server> {
  const server = createHttpServer((req, res) => {
    void app.handle(req, res);
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bindHost, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

/** The scan source the hosted server uses: never the World key unless EDGE_HOSTED_WORLD_LIVE is on. */
export const hostedSource = (worldLive: boolean, source: ScanSource = defaultSource): ScanSource =>
  worldLive
    ? source
    : async () => {
        throw new Error(WORLD_LIVE_OFF);
      };

/** Production wiring for one user's handlers: random IDs, per-user caps, data-terms switches. */
export function hostedHandlersFactory(config: HostedConfig, env: Record<string, string | undefined>) {
  const reference = cachedReferenceSource(defaultReferenceSource);
  const source = hostedSource(config.worldLive);
  return () =>
    createHandlers(
      source,
      defaultLedgerPaths,
      defaultPhoenixBuilder,
      () => ticketLimitsFromEnv(env),
      reference,
      Date.now,
      env,
      defaultSportsReferenceSource,
      {
        idMode: "random",
        maxEvaluations: config.limits.maxEvaluationsPerUser,
        maxTickets: config.limits.maxTicketsPerUser,
        polymarketEnabled: config.polymarketEnabled,
        liveIdeasOnly: true,
        calibrationOnly: true,
      },
    );
}

/** Key set that follows the jwks_uri in the current metadata (it is refreshed hourly). */
export function keysFromMetadata(metadata: Pick<MetadataSource, "current">): JWTVerifyGetKey {
  let cached: { uri: string; keys: JWTVerifyGetKey } | undefined;
  return (protectedHeader, token) => {
    const uri = metadata.current().jwks_uri;
    if (cached?.uri !== uri) cached = { uri, keys: remoteKeys(uri) };
    return cached.keys(protectedHeader, token);
  };
}

async function main(): Promise<void> {
  // Settings from the repo-root .env and Keychain (Mac mini), or the host's own environment.
  loadLocalEnvAtStartup();
  const env = { ...process.env, EDGE_MCP_PROFILE: process.env.EDGE_MCP_PROFILE ?? "hosted" };
  const loaded = loadHostedConfig(env, REPO_ROOT);
  if (!loaded.ok) {
    process.stderr.write(`edge-desk hosted mcp: refusing to start:\n- ${loaded.errors.join("\n- ")}\n`);
    process.exit(1);
  }
  const config = loaded.config;
  const logger = createRequestLogger();
  // Fail closed: a malformed block list stops the start instead of unblocking everyone.
  readBlocklist(config.blocklistFile);
  const metadata = await startMetadataSource(config.authkitIssuer, { onError: (m) => logger.error(m) });
  const verifier = createAuthKitVerifier({
    issuer: config.authkitIssuer,
    resource: config.resourceUrl,
    keys: keysFromMetadata(metadata),
  });
  const usage = createUsageStore({ dir: config.usageDir, retentionDays: config.usageRetentionDays });
  await usage.load();
  const app = createHostedApp({
    config,
    metadata,
    verifier,
    usage,
    blocklist: createBlocklist(config.blocklistFile, { onError: (m) => logger.error(m) }),
    logger,
    makeHandlers: hostedHandlersFactory(config, env),
  });
  const flush = () => usage.flush().catch((err: unknown) => logger.error(`usage flush: ${String(err)}`));
  const flushTimer = setInterval(flush, USAGE_FLUSH_MS);
  flushTimer.unref();
  const server = await listen(app, config.port, config.bindHost);
  process.stderr.write(
    `edge-desk hosted mcp: listening on http://${config.bindHost}:${config.port}${config.resourceUrl.pathname} ` +
      `(tools: ${[...app.policy.tools].sort().join(", ")})\n`,
  );
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(flushTimer);
    metadata.stop();
    server.close();
    server.closeIdleConnections();
    void Promise.allSettled([app.close(), flush()]).then(() => process.exit(0));
    // Do not hang on a stuck connection.
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

const isMain =
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err: unknown) => {
    process.stderr.write(
      `edge-desk hosted mcp: refusing to start: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
