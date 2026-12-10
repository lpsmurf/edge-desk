// Settings for the hosted (shared, public) HTTP server, parsed once from env (spec 029).
// Pure: no I/O. Invalid values fall back to the defaults; switches that widen exposure default off.

export interface HostedConfig {
  /** Interface the HTTP server binds to; public traffic arrives through Cloudflare. */
  bindHost: string;
  port: number;
  /** Host header values accepted (lower case, no port). */
  allowedHosts: readonly string[];
  /** Origin header values accepted; a request with any other Origin is refused. Empty = none. */
  allowedOrigins: readonly string[];
  /** Take the client IP from CF-Connecting-IP (only when the server sits behind Cloudflare). */
  trustCloudflare: boolean;
  /** Tool calls per minute per client (all tools together) and burst. */
  clientPerMinute: number;
  clientBurst: number;
  /** Per-client limit for the heavy tools (prepare_ticket, world_book_exposure). */
  heavyPerMinute: number;
  heavyBurst: number;
  /** Per-tool limit across all clients (protects the server's upstream quotas). */
  globalPerMinute: number;
  globalBurst: number;
  /** In-flight HTTP requests per client and overall. */
  clientConcurrency: number;
  globalConcurrency: number;
  maxBodyBytes: number;
  toolTimeoutMs: number;
  /** Clients whose stores are kept; the least recently seen is dropped beyond this. */
  maxClients: number;
  clientIdleMs: number;
  /** New clients admitted per minute (and burst) across the server. */
  newClientsPerMinute: number;
  newClientsBurst: number;
  /** Per-client store bounds. */
  maxEvaluations: number;
  maxTickets: number;
  /** Polymarket sports reference (data terms, spec 029 FR-011). */
  polymarketEnabled: boolean;
  /** list_ideas / explain_idea with Edge Desk's own World API key (FR-012). */
  worldLive: boolean;
  /** Tools turned off by the operator without a code change. */
  disabledTools: readonly string[];
  /** EDGE_DESK_URL when https: base of open_order_in_wallet links (the tool is off without it). */
  webUrl: string | undefined;
}

export const HEAVY_TOOLS: readonly string[] = ["prepare_ticket", "world_book_exposure"];

export const DEFAULT_HOSTED_CONFIG: HostedConfig = {
  bindHost: "127.0.0.1",
  port: 8787,
  allowedHosts: ["mcp.edgedesk.hfsp.cloud"],
  allowedOrigins: [],
  trustCloudflare: false,
  clientPerMinute: 30,
  clientBurst: 10,
  heavyPerMinute: 6,
  heavyBurst: 3,
  globalPerMinute: 120,
  globalBurst: 30,
  clientConcurrency: 4,
  globalConcurrency: 64,
  maxBodyBytes: 512 * 1024,
  toolTimeoutMs: 20_000,
  maxClients: 2000,
  clientIdleMs: 30 * 60_000,
  newClientsPerMinute: 60,
  newClientsBurst: 30,
  maxEvaluations: 200,
  maxTickets: 50,
  polymarketEnabled: false,
  worldLive: false,
  disabledTools: [],
  webUrl: undefined,
};

type Env = Record<string, string | undefined>;

const positive = (v: string | undefined, dflt: number, max = Number.MAX_SAFE_INTEGER): number => {
  const n = v === undefined || v.trim() === "" ? Number.NaN : Number(v);
  return Number.isFinite(n) && n > 0 && n <= max ? n : dflt;
};
const int = (v: string | undefined, dflt: number, max?: number) => Math.floor(positive(v, dflt, max));
const flag = (v: string | undefined, dflt: boolean): boolean => {
  if (v === undefined || v.trim() === "") return dflt;
  return ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());
};
const list = (v: string | undefined, dflt: readonly string[]): readonly string[] => {
  if (v === undefined || v.trim() === "") return dflt;
  return v
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== "");
};
const httpsUrl = (v: string | undefined): string | undefined => {
  if (v === undefined || v.trim() === "") return undefined;
  try {
    const u = new URL(v.trim());
    return u.protocol === "https:" || u.hostname === "localhost" || u.hostname === "127.0.0.1"
      ? u.origin
      : undefined;
  } catch {
    return undefined;
  }
};

export function hostedConfigFromEnv(env: Env): HostedConfig {
  const d = DEFAULT_HOSTED_CONFIG;
  return Object.freeze({
    bindHost: env.EDGE_MCP_BIND?.trim() || d.bindHost,
    port: int(env.EDGE_MCP_PORT, d.port, 65535),
    allowedHosts: list(env.EDGE_MCP_ALLOWED_HOSTS, d.allowedHosts),
    allowedOrigins: list(env.EDGE_MCP_ALLOWED_ORIGINS, d.allowedOrigins),
    trustCloudflare: flag(env.EDGE_MCP_TRUST_CF, d.trustCloudflare),
    clientPerMinute: positive(env.EDGE_MCP_CLIENT_RATE_PER_MIN, d.clientPerMinute),
    clientBurst: int(env.EDGE_MCP_CLIENT_RATE_BURST, d.clientBurst),
    heavyPerMinute: positive(env.EDGE_MCP_HEAVY_RATE_PER_MIN, d.heavyPerMinute),
    heavyBurst: int(env.EDGE_MCP_HEAVY_RATE_BURST, d.heavyBurst),
    globalPerMinute: positive(env.EDGE_MCP_GLOBAL_RATE_PER_MIN, d.globalPerMinute),
    globalBurst: int(env.EDGE_MCP_GLOBAL_RATE_BURST, d.globalBurst),
    clientConcurrency: int(env.EDGE_MCP_CLIENT_CONCURRENCY, d.clientConcurrency, 1000),
    globalConcurrency: int(env.EDGE_MCP_GLOBAL_CONCURRENCY, d.globalConcurrency, 10_000),
    maxBodyBytes: int(env.EDGE_MCP_MAX_BODY_BYTES, d.maxBodyBytes, 4 * 1024 * 1024),
    toolTimeoutMs: int(env.EDGE_MCP_TOOL_TIMEOUT_MS, d.toolTimeoutMs, 120_000),
    maxClients: int(env.EDGE_MCP_MAX_CLIENTS, d.maxClients, 100_000),
    clientIdleMs: int(env.EDGE_MCP_CLIENT_IDLE_MS, d.clientIdleMs),
    newClientsPerMinute: positive(env.EDGE_MCP_NEW_CLIENTS_PER_MIN, d.newClientsPerMinute),
    newClientsBurst: int(env.EDGE_MCP_NEW_CLIENTS_BURST, d.newClientsBurst),
    maxEvaluations: int(env.EDGE_MCP_CLIENT_MAX_EVALUATIONS, d.maxEvaluations, 500),
    maxTickets: int(env.EDGE_MCP_CLIENT_MAX_TICKETS, d.maxTickets, 200),
    polymarketEnabled: flag(env.EDGE_POLYMARKET_ENABLED, d.polymarketEnabled),
    worldLive: flag(env.EDGE_HOSTED_WORLD_LIVE, d.worldLive),
    disabledTools: list(env.EDGE_MCP_DISABLED_TOOLS, d.disabledTools),
    webUrl: httpsUrl(env.EDGE_DESK_URL),
  });
}
