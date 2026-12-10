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
import { join } from "node:path";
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
import { type Blocklist, createBlocklist, loadBlocklist } from "./blocklist.js";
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
  type RetainedBudget,
  type ScanSource,
  ticketLimitsFromEnv,
} from "./handlers.js";
import { type HostedConfig, loadHostedConfig } from "./hosted-config.js";
import { cachedReferenceSource } from "./reference-cache.js";
import { createRequestLogger, type RequestLogger } from "./request-log.js";
import { createServer } from "./server.js";
import { hostedPolicy, type ToolPolicy } from "./tool-policy.js";
import { createUsageStore, type UsageStore } from "./usage-store.js";
import { loadWorldKeyCredential, type SharedScanOptions, sharedScan } from "./world-allowance.js";

export const USAGE_FLUSH_MS = 60_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const HEADERS_TIMEOUT_MS = 10_000;
/** The hosted server has no change feeds: every subscriptions/listen is refused before it holds a slot. */
export const MAX_SUBSCRIPTIONS = 0;
/** How often expired evaluations and tickets are dropped across all users. */
export const SWEEP_MS = 60_000;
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
  /**
   * Builds one user's handlers (stores per user: no user can read, use or evict another's IDs). Every
   * instance charges its stores to the one shared budget passed in.
   */
  makeHandlers: (budget: RetainedBudget) => Handlers;
  clock?: () => number;
}

export interface HostedApp {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** The tool policy the server registers. */
  policy: ToolPolicy;
  /** Users with stores in memory, and the estimated bytes all of them keep. */
  stats(): { users: number; retainedBytes: number };
  /** Drops expired entries everywhere (also runs on a timer). */
  sweep(): void;
  close(): Promise<void>;
}

/**
 * One handlers instance per user, least recently active evicted beyond maxUsers. An evicted or idle-empty
 * user's entries are disposed, returning their bytes to the shared budget. A user with a call running is
 * pinned: never swept away or evicted until the call ends (the pool may briefly exceed maxUsers, bounded
 * by the in-flight limits).
 */
export function createHandlerPool(maxUsers: number, make: () => Handlers) {
  const pool = new Map<string, Handlers>();
  const active = new Map<string, number>();
  const busy = (sub: string) => (active.get(sub) ?? 0) > 0;
  const evictOverflow = () => {
    for (const [k, old] of pool) {
      if (pool.size <= maxUsers) break;
      if (busy(k)) continue;
      old.dispose?.();
      pool.delete(k);
    }
  };
  const get = (sub: string): Handlers => {
    let h = pool.get(sub);
    if (h) pool.delete(sub);
    else h = make();
    pool.set(sub, h);
    evictOverflow();
    return h;
  };
  return {
    get,
    /** The user's handlers, pinned until release() (call it exactly once, when the call ends). */
    use(sub: string): { handlers: Handlers; release: () => void } {
      active.set(sub, (active.get(sub) ?? 0) + 1);
      const handlers = get(sub);
      let released = false;
      return {
        handlers,
        release: () => {
          if (released) return;
          released = true;
          const n = (active.get(sub) ?? 1) - 1;
          if (n <= 0) active.delete(sub);
          else active.set(sub, n);
          evictOverflow();
        },
      };
    },
    /** Sweeps every user's stores and forgets idle users left with nothing stored. */
    sweep(nowMs?: number) {
      for (const [k, h] of pool) {
        h.sweep?.(nowMs);
        if (!busy(k) && (h.retainedBytes?.() ?? 1) === 0) {
          h.dispose?.();
          pool.delete(k);
        }
      }
    },
    get size() {
      return pool.size;
    },
  };
}

/**
 * Handlers for one user that resolve the user's pool entry only when a tool runs (tools/call). Listing
 * tools or any other method never creates or refreshes a pool entry, so idle accounts cost nothing.
 */
export function lazyHandlers(use: () => { handlers: Handlers; release: () => void }): Handlers {
  return new Proxy({} as Handlers, {
    get(_target, prop) {
      // Not a thenable: awaiting the object must not call into a user's handlers.
      if (prop === "then") return undefined;
      return (...args: unknown[]) => {
        const { handlers, release } = use();
        let out: unknown;
        try {
          const h = handlers as unknown as Record<PropertyKey, unknown>;
          const fn = h[prop];
          if (typeof fn !== "function") throw new Error("unknown handler");
          out = (fn as (...a: unknown[]) => unknown).apply(h, args);
        } catch (err) {
          release();
          throw err;
        }
        // Pinned until an async call settles, so the sweep or eviction cannot drop it mid-call.
        if (out instanceof Promise) return out.finally(release);
        release();
        return out;
      };
    },
  });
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
  // Always the hosted policy: the HTTP entry never registers the local tool set (record_world_fill).
  const policy = hostedPolicy({
    worldLive: config.worldLive,
    disabledTools: config.disabledTools,
    deadlineMs: limits.toolDeadlineMs,
  });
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
  const budget: RetainedBudget = { maxBytes: limits.retainedBytesMax, usedBytes: 0 };
  const handlers = createHandlerPool(limits.maxUsers, () => deps.makeHandlers(budget));
  const sweepTimer = setInterval(() => handlers.sweep(clock()), SWEEP_MS);
  sweepTimer.unref();

  const mcp = createMcpHandler(
    (ctx) => {
      const sub = userIdOf(ctx.authInfo);
      // The gate runs before every request; without a verified user there is no server to build.
      if (sub === null) throw new Error("unauthenticated request reached the MCP handler");
      const note = ctx.authInfo?.extra?.requestNote as RequestNote | undefined;
      return createServer(
        lazyHandlers(() => handlers.use(sub)),
        userLimits.forUser(sub, (tool) => note?.tools.push(tool)),
        policy,
      );
    },
    {
      legacy: "stateless",
      maxRequestBodySize: limits.maxBodyBytes,
      maxSubscriptions: MAX_SUBSCRIPTIONS,
      // Never the error message: SDK errors (a JSON SyntaxError, for one) can quote the request body.
      // The message is only matched against the SDK's fixed listen-refusal text, never logged. Clients
      // such as Claude Code ask for change feeds after connecting; refusing them is expected here.
      onerror: (err: Error) =>
        logger.error(
          err.message.startsWith("subscriptions/listen refused") ? "listen-refused" : "mcp-handler-error",
        ),
    },
  );
  const nodeHandler = toNodeHandler(mcp, {
    maxRequestBodySize: limits.maxBodyBytes,
    onerror: () => logger.error("node-adapter-error"),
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
      } catch {
        logger.error("request-error");
        text(res, 500, "internal error");
      }
    },
    stats: () => ({ users: handlers.size, retainedBytes: budget.usedBytes }),
    sweep: () => handlers.sweep(clock()),
    close: () => {
      clearInterval(sweepTimer);
      return mcp.close();
    },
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
export const hostedSource = (
  worldLive: boolean,
  source: ScanSource = defaultSource,
  allowance: SharedScanOptions = { ttlMs: 60_000, perDay: 500 },
): ScanSource =>
  worldLive
    ? sharedScan(source, allowance).source
    : async () => {
        throw new Error(WORLD_LIVE_OFF);
      };

/** Production wiring for one user's handlers: random IDs, per-user caps, data-terms switches. */
export function hostedHandlersFactory(config: HostedConfig, env: Record<string, string | undefined>) {
  const reference = cachedReferenceSource(defaultReferenceSource);
  const source = hostedSource(config.worldLive, defaultSource, {
    ttlMs: config.limits.worldScanTtlMs,
    perDay: config.limits.worldScansPerDay,
    // Next to the usage record (kept across redeploys); the retention sweep ignores this name.
    stateFile: join(config.usageDir, "world-scans.json"),
  });
  return (budget: RetainedBudget) =>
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
        maxEntryBytes: config.limits.maxEntryBytes,
        budget,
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
  // On a server the World key arrives as a systemd credential file, never as a plain env line.
  loadWorldKeyCredential();
  // Hosted only: loadHostedConfig refuses any EDGE_MCP_PROFILE other than "hosted" (or unset).
  const env = { ...process.env };
  const loaded = loadHostedConfig(env, REPO_ROOT);
  if (!loaded.ok) {
    process.stderr.write(`edge-desk hosted mcp: refusing to start:\n- ${loaded.errors.join("\n- ")}\n`);
    process.exit(1);
  }
  const config = loaded.config;
  const logger = createRequestLogger();
  // Fail closed: a malformed block list stops the start instead of unblocking everyone.
  // The startup list seeds the live one, so a later bad edit keeps it.
  const blocked = loadBlocklist(config.blocklistFile);
  const metadata = await startMetadataSource(config.authkitIssuer, {
    onError: () => logger.error("metadata-refresh-failed"),
  });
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
    blocklist: createBlocklist(config.blocklistFile, {
      onError: () => logger.error("blocklist-reload-failed"),
      initial: blocked,
    }),
    logger,
    makeHandlers: hostedHandlersFactory(config, env),
  });
  const flush = () => usage.flush().catch(() => logger.error("usage-flush-failed"));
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
