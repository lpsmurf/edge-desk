// Settings for the hosted (shared, public) MCP server (spec 029). Pure: env in, frozen config out.
// Invalid numbers fall back to their defaults; missing required values are reported, never guessed.
import { resolve } from "node:path";
import { TOOL_POLICY } from "./tool-policy.js";

export type Profile = "local" | "hosted";

export interface HostedLimits {
  /** Pre-auth requests per minute per client IP (protects the token verifier from floods). */
  ipPerMinute: number;
  /** Tool calls per minute per user, and the burst allowed back to back. */
  userPerMinute: number;
  userBurst: number;
  /** Per-user rate for the heavier tools (prepare_ticket, world_book_exposure). */
  heavyPerMinute: number;
  /** Tool calls per user per UTC day. */
  dailyCap: number;
  /** Calls per user per UTC day to the tools that use Edge Desk's World key (World live only). */
  worldUserDailyCap: number;
  /** Live World scans per UTC day across all users, and how long one scan is shared, ms. */
  worldScansPerDay: number;
  worldScanTtlMs: number;
  /** In-flight HTTP requests per user, and overall. */
  userMaxInFlight: number;
  globalMaxInFlight: number;
  /** Per-tool calls per minute across all users (protects upstream quotas), and its burst. */
  globalToolPerMinute: number;
  globalToolBurst: number;
  /** Largest accepted request body, bytes. */
  maxBodyBytes: number;
  /** Deadline for one tool call, ms. */
  toolDeadlineMs: number;
  /** Stored evaluations and World tickets per user. */
  maxEvaluationsPerUser: number;
  maxTicketsPerUser: number;
  /** Users whose stores are kept in memory at once (least recently active evicted first). */
  maxUsers: number;
  /** Largest estimated size of one stored evaluation or ticket, bytes. */
  maxEntryBytes: number;
  /** Estimated bytes all users' stores may keep together; stores refuse beyond it. */
  retainedBytesMax: number;
  /** Fraction of each global per-tool bucket one user may use (so a few accounts cannot starve a tool). */
  userGlobalShare: number;
}

export interface HostedConfig {
  profile: Profile;
  /** Public hostname the Host header must carry (no port). */
  publicHost: string;
  /** Hostnames a browser Origin header may carry; empty = refuse every request with an Origin. */
  allowedOrigins: readonly string[];
  /** Take the client IP from CF-Connecting-IP (only behind Cloudflare). */
  trustCloudflare: boolean;
  /** Public web app URL (https) that open_order_in_wallet links point to (EDGE_DESK_URL). */
  webUrl: string;
  /** Always 127.0.0.1: public traffic arrives through Cloudflare (FR-004). */
  bindHost: "127.0.0.1";
  port: number;
  /** RFC 8707 resource identifier of this server: the token audience. */
  resourceUrl: URL;
  /** WorkOS AuthKit issuer (e.g. https://<subdomain>.authkit.app). */
  authkitIssuer: string;
  polymarketEnabled: boolean;
  worldLive: boolean;
  disabledTools: ReadonlySet<string>;
  usageDir: string;
  usageRetentionDays: number;
  blocklistFile: string;
  limits: HostedLimits;
}

export const DEFAULT_HOSTED_LIMITS: HostedLimits = Object.freeze({
  ipPerMinute: 60,
  userPerMinute: 30,
  userBurst: 10,
  heavyPerMinute: 6,
  dailyCap: 500,
  worldUserDailyCap: 20,
  worldScansPerDay: 500,
  worldScanTtlMs: 60_000,
  userMaxInFlight: 4,
  globalMaxInFlight: 64,
  globalToolPerMinute: 120,
  globalToolBurst: 30,
  maxBodyBytes: 512 * 1024,
  toolDeadlineMs: 20_000,
  maxEvaluationsPerUser: 50,
  maxTicketsPerUser: 20,
  maxUsers: 1000,
  maxEntryBytes: 64 * 1024,
  retainedBytesMax: 256 * 1024 * 1024,
  userGlobalShare: 0.1,
});

export const DEFAULT_PORT = 8787;
export const DEFAULT_USAGE_RETENTION_DAYS = 90;

type Env = Record<string, string | undefined>;

const positive = (v: string | undefined, dflt: number, integer = true): number => {
  const n = v === undefined || v.trim() === "" ? Number.NaN : Number(v);
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return integer ? Math.floor(n) || dflt : n;
};

/** "1", "true", "yes", "on" = true; "0", "false", "no", "off" = false; anything else = the default. */
export function flag(v: string | undefined, dflt: boolean): boolean {
  const s = v?.trim().toLowerCase();
  if (s === "1" || s === "true" || s === "yes" || s === "on") return true;
  if (s === "0" || s === "false" || s === "no" || s === "off") return false;
  return dflt;
}

const list = (v: string | undefined): string[] =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

/** Accepts "https://app.example.com" or "app.example.com"; returns the hostname, or null. */
export function originHostname(entry: string): string | null {
  try {
    return new URL(entry.includes("://") ? entry : `https://${entry}`).hostname || null;
  } catch {
    return null;
  }
}

const isLocalHost = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "[::1]";

/** The URL when it is https (or http on localhost, for tests), without a fragment or query. */
function httpsUrl(v: string): URL | null {
  try {
    const u = new URL(v);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocalHost(u.hostname))) return null;
    if (u.search !== "" || u.hash !== "") return null;
    return u;
  } catch {
    return null;
  }
}

export type HostedConfigResult = { ok: true; config: HostedConfig } | { ok: false; errors: string[] };

/**
 * Reads the hosted server's env. `repoRoot` anchors the default usage and block list paths
 * (`<repo>/data/…`, gitignored). Defaults: Polymarket and World live off; profile hosted.
 */
export function loadHostedConfig(env: Env, repoRoot: string): HostedConfigResult {
  const errors: string[] = [];
  // The HTTP entry is the hosted server only: a local profile would expose every tool (record_world_fill
  // included) to the public, so any other value refuses to start.
  const profileRaw = env.EDGE_MCP_PROFILE?.trim() ?? "";
  if (profileRaw !== "" && profileRaw !== "hosted") {
    errors.push(
      `EDGE_MCP_PROFILE must be "hosted" (or unset) for the HTTP server, not "${profileRaw.slice(0, 20)}"`,
    );
  }
  const profile: Profile = "hosted";

  const publicHost = (env.EDGE_MCP_PUBLIC_HOST ?? "").trim().toLowerCase();
  if (publicHost === "" || publicHost.includes("/") || publicHost.includes(":")) {
    errors.push("EDGE_MCP_PUBLIC_HOST must be the public hostname, e.g. mcp.edgedesk.hfsp.cloud");
  }
  const resourceRaw = env.EDGE_MCP_RESOURCE_URL?.trim() || (publicHost ? `https://${publicHost}/mcp` : "");
  const resourceUrl = httpsUrl(resourceRaw);
  if (resourceUrl === null) {
    errors.push("EDGE_MCP_RESOURCE_URL must be an https URL without query or fragment");
  }
  const authkitIssuer = (env.EDGE_AUTHKIT_ISSUER ?? "").trim().replace(/\/+$/, "");
  if (httpsUrl(authkitIssuer) === null) {
    errors.push(
      "EDGE_AUTHKIT_ISSUER must be the AuthKit issuer URL (https), e.g. https://<name>.authkit.app",
    );
  }

  const allowedOrigins: string[] = [];
  for (const entry of list(env.EDGE_MCP_ALLOWED_ORIGINS)) {
    const h = originHostname(entry);
    if (h === null) errors.push(`EDGE_MCP_ALLOWED_ORIGINS: "${entry}" is not an origin or hostname`);
    else allowedOrigins.push(h);
  }

  const d = DEFAULT_HOSTED_LIMITS;
  const limits: HostedLimits = Object.freeze({
    ipPerMinute: positive(env.EDGE_MCP_IP_PER_MIN, d.ipPerMinute),
    userPerMinute: positive(env.EDGE_MCP_USER_PER_MIN, d.userPerMinute),
    userBurst: positive(env.EDGE_MCP_USER_BURST, d.userBurst),
    heavyPerMinute: positive(env.EDGE_MCP_USER_HEAVY_PER_MIN, d.heavyPerMinute),
    dailyCap: positive(env.EDGE_MCP_USER_DAILY_CAP, d.dailyCap),
    worldUserDailyCap: positive(env.EDGE_MCP_USER_WORLD_DAILY_CAP, d.worldUserDailyCap),
    worldScansPerDay: positive(env.EDGE_HOSTED_WORLD_SCANS_PER_DAY, d.worldScansPerDay),
    worldScanTtlMs: positive(env.EDGE_HOSTED_WORLD_SCAN_TTL_SEC, d.worldScanTtlMs / 1000) * 1000,
    userMaxInFlight: positive(env.EDGE_MCP_USER_MAX_IN_FLIGHT, d.userMaxInFlight),
    globalMaxInFlight: positive(env.EDGE_MCP_GLOBAL_MAX_IN_FLIGHT, d.globalMaxInFlight),
    globalToolPerMinute: positive(env.EDGE_MCP_GLOBAL_TOOL_PER_MIN, d.globalToolPerMinute),
    globalToolBurst: positive(env.EDGE_MCP_GLOBAL_TOOL_BURST, d.globalToolBurst),
    maxBodyBytes: positive(env.EDGE_MCP_MAX_BODY_BYTES, d.maxBodyBytes),
    toolDeadlineMs: positive(env.EDGE_MCP_TOOL_DEADLINE_MS, d.toolDeadlineMs),
    maxEvaluationsPerUser: positive(env.EDGE_MCP_CLIENT_MAX_EVALUATIONS, d.maxEvaluationsPerUser),
    maxTicketsPerUser: positive(env.EDGE_MCP_CLIENT_MAX_TICKETS, d.maxTicketsPerUser),
    maxUsers: positive(env.EDGE_MCP_MAX_USERS, d.maxUsers),
    maxEntryBytes: positive(env.EDGE_MCP_MAX_ENTRY_BYTES, d.maxEntryBytes),
    retainedBytesMax: positive(env.EDGE_MCP_RETAINED_BYTES_MAX, d.retainedBytesMax),
    userGlobalShare: Math.min(1, positive(env.EDGE_MCP_USER_GLOBAL_SHARE, d.userGlobalShare, false)),
  });

  const trustCloudflare = flag(env.EDGE_MCP_TRUST_CF, false);
  if (!trustCloudflare && !flag(env.EDGE_MCP_ALLOW_DIRECT, false)) {
    errors.push(
      "EDGE_MCP_TRUST_CF must be 1 (traffic through Cloudflare); set EDGE_MCP_ALLOW_DIRECT=1 only for a deliberate direct setup",
    );
  }
  const webUrlRaw = (env.EDGE_DESK_URL ?? "").trim();
  const webUrl = httpsUrl(webUrlRaw);
  if (webUrl === null)
    errors.push("EDGE_DESK_URL must be the public web app URL (https), e.g. https://edgedesk.hfsp.cloud");

  const disabledTools = new Set(list(env.EDGE_MCP_DISABLED_TOOLS));
  for (const name of disabledTools) {
    if (!(name in TOOL_POLICY)) errors.push(`EDGE_MCP_DISABLED_TOOLS: unknown tool "${name.slice(0, 64)}"`);
  }

  const worldLive = flag(env.EDGE_HOSTED_WORLD_LIVE, false);
  if (worldLive && !env.WORLD_API_KEY?.trim()) {
    errors.push(
      "EDGE_HOSTED_WORLD_LIVE=1 needs WORLD_API_KEY (systemd credential world-api-key); without it every user would get fixture data",
    );
  }

  const port = positive(env.EDGE_MCP_PORT, DEFAULT_PORT);
  if (port > 65535) errors.push("EDGE_MCP_PORT must be at most 65535");

  if (errors.length > 0 || resourceUrl === null || webUrl === null) return { ok: false, errors };
  return {
    ok: true,
    config: Object.freeze({
      profile,
      publicHost,
      allowedOrigins: Object.freeze(allowedOrigins),
      trustCloudflare,
      webUrl: webUrlRaw,
      bindHost: "127.0.0.1",
      port,
      resourceUrl,
      authkitIssuer,
      // Off on the hosted server until the data terms allow it (spec 029 Decision 2); on locally.
      polymarketEnabled: flag(env.EDGE_POLYMARKET_ENABLED, false),
      worldLive,
      disabledTools,
      usageDir: env.EDGE_MCP_USAGE_DIR?.trim() || resolve(repoRoot, "data/hosted-usage"),
      usageRetentionDays: positive(env.EDGE_MCP_USAGE_RETENTION_DAYS, DEFAULT_USAGE_RETENTION_DAYS),
      blocklistFile: env.EDGE_MCP_BLOCKLIST_FILE?.trim() || resolve(repoRoot, "data/hosted-blocklist.json"),
      limits,
    }),
  };
}
