/**
 * Host allowlist (DNS rebinding) and same-origin gate for /api routes. Pure functions over Headers
 * so they are testable; `proxy.ts` applies them before any route handler or rate limiter runs.
 */

type Env = Record<string, string | undefined>;

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Lowercased host (with port when present) with a trailing dot removed; "" for junk. */
function normalizeHost(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

function hostname(host: string): string {
  // "[::1]:3055" -> "[::1]"; "localhost:3055" -> "localhost"
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end === -1 ? host : host.slice(0, end + 1);
  }
  return host.split(":")[0] ?? "";
}

function stripScheme(v: string): string {
  return v.replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");
}

/** Exact hosts allowed beyond loopback: EDGE_ALLOWED_HOSTS (comma-separated) and Vercel's own URLs. */
export function extraAllowedHosts(env: Env = process.env): Set<string> {
  const out = new Set<string>();
  const add = (v: string | undefined) => {
    const h = normalizeHost(v ? stripScheme(v.trim()) : "");
    if (h) out.add(h);
  };
  for (const h of (env.EDGE_ALLOWED_HOSTS ?? "").split(",")) add(h);
  add(env.VERCEL_URL);
  add(env.VERCEL_PROJECT_PRODUCTION_URL);
  return out;
}

/** True for a loopback host (any port) or an explicitly configured host. */
export function isAllowedHost(rawHost: string | null | undefined, env: Env = process.env): boolean {
  const host = normalizeHost(rawHost);
  if (!host || /[\s/@\\]/.test(host)) return false;
  if (LOCAL_HOSTNAMES.has(hostname(host)) && /^(?:\[::1\]|[^:[\]]+)(?::\d{1,5})?$/.test(host)) return true;
  return extraAllowedHosts(env).has(host);
}

export interface GuardRejection {
  status: 403 | 415 | 421;
  code: "host-not-allowed" | "cross-site" | "unsupported-media-type";
  message: string;
}

/** Host check for every request. Null when allowed. */
export function checkHost(headers: Headers, env: Env = process.env): GuardRejection | null {
  if (isAllowedHost(headers.get("host"), env)) return null;
  return { status: 421, code: "host-not-allowed", message: "This host is not allowed." };
}

/**
 * The scheme this deployment serves a host on, from configuration only — never from the request:
 * Next.js derives nextUrl.protocol from a client-sent X-Forwarded-Proto, so the request cannot be
 * trusted to say its own scheme. Loopback is the local dev/start server (plain http); Vercel URLs are
 * https; an EDGE_ALLOWED_HOSTS entry is https unless written with an explicit "http://" prefix.
 */
function configuredScheme(host: string, env: Env): string | null {
  if (LOCAL_HOSTNAMES.has(hostname(host))) return "http:";
  for (const v of [env.VERCEL_URL, env.VERCEL_PROJECT_PRODUCTION_URL]) {
    if (v && normalizeHost(stripScheme(v.trim())) === host) return "https:";
  }
  for (const raw of (env.EDGE_ALLOWED_HOSTS ?? "").split(",")) {
    const entry = raw.trim();
    if (!entry || normalizeHost(stripScheme(entry)) !== host) continue;
    return /^http:\/\//i.test(entry) ? "http:" : "https:";
  }
  return null;
}

/** The request's own origin as a URL: configured scheme + Host header. Null when the Host is missing or not allowed. */
function ownOrigin(headers: Headers, env: Env): URL | null {
  const host = normalizeHost(headers.get("host"));
  if (!isAllowedHost(host, env)) return null;
  const scheme = configuredScheme(host, env);
  if (scheme === null) return null;
  try {
    return new URL(`${scheme}//${host}`);
  } catch {
    return null;
  }
}

/**
 * Same-origin gate for /api: runs before the rate limiter so a cross-site no-cors request cannot
 * spend the shared bucket. A cross-site Sec-Fetch-Site is refused; an Origin must equal the
 * request's own origin exactly (scheme, hostname and effective port), not merely be an allowed
 * host: another local port (localhost:9999) is a different origin.
 * Requests with neither Origin nor Sec-Fetch-Site pass on purpose: browsers send at least one of
 * them on every cross-site request, so only non-browser clients (curl, the MCP server, the CLI)
 * arrive headerless, and those are not a CSRF vector; the Host allowlist still applies to them.
 */
export function checkSameOrigin(
  method: string,
  pathname: string,
  headers: Headers,
  env: Env = process.env,
): GuardRejection | null {
  const crossSite: GuardRejection = {
    status: 403,
    code: "cross-site",
    message: "Cross-site requests are not allowed.",
  };
  const site = headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return crossSite;
  const origin = headers.get("origin");
  if (origin !== null) {
    let from: URL;
    try {
      from = new URL(origin);
    } catch {
      return crossSite;
    }
    const own = ownOrigin(headers, env);
    if (
      own === null ||
      from.protocol !== own.protocol ||
      from.hostname !== own.hostname ||
      from.port !== own.port
    ) {
      return crossSite;
    }
  }
  if (method === "POST" && pathname === "/api/ticket/phoenix") {
    const type = (headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    if (type !== "application/json") {
      return {
        status: 415,
        code: "unsupported-media-type",
        message: "Content-Type must be application/json.",
      };
    }
  }
  return null;
}

export function rejectionResponse(r: GuardRejection): Response {
  return Response.json(
    { code: r.code, message: r.message },
    { status: r.status, headers: { "cache-control": "no-store" } },
  );
}
