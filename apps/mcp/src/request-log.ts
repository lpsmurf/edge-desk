// The only logger the hosted HTTP entry uses (spec 029 FR-009). Fixed fields only: time, method, path,
// status, duration, tool name and a client tag = HMAC(daily secret, IP), truncated. Never a body,
// argument, result, header, token, wallet address or ticket. Errors log a fixed category, never a raw
// message: SDK and transport errors can quote the request body (a JSON SyntaxError does).
import { createHmac, randomBytes } from "node:crypto";

export interface RequestLogEntry {
  method: string;
  /** Path only; the query string is dropped. */
  path: string;
  status: number;
  durationMs: number;
  /** Tool names called in this request (names come from the server's own registry). */
  tools?: readonly string[];
  /** Client IP; logged only as the daily HMAC tag. */
  ip?: string;
}

/** The only error lines the hosted server writes. */
export type ErrorCategory =
  | "mcp-handler-error"
  | "listen-refused"
  | "node-adapter-error"
  | "request-error"
  | "metadata-refresh-failed"
  | "blocklist-reload-failed"
  | "usage-flush-failed";

export interface RequestLogger {
  request(entry: RequestLogEntry): void;
  error(category: ErrorCategory): void;
}

/** Tool names are only logged when they look like ours (no free text from a request ever reaches the log). */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** Paths are logged only when known; anything else is logged as "other". */
const KNOWN_PATHS = new Set([
  "/mcp",
  "/healthz",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
]);

export function createRequestLogger(
  write: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
  clock: () => number = Date.now,
): RequestLogger {
  let secret: { day: string; key: Buffer } | undefined;
  const tag = (ip: string, nowMs: number): string => {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    // A fresh random key each UTC day, never written anywhere: tags cannot be joined across days.
    if (secret?.day !== day) secret = { day, key: randomBytes(32) };
    return createHmac("sha256", secret.key).update(ip).digest("hex").slice(0, 12);
  };
  return {
    request(e) {
      const nowMs = clock();
      const path = e.path.split("?")[0] ?? "";
      const line: Record<string, unknown> = {
        time: new Date(nowMs).toISOString(),
        method: /^[A-Z]{1,10}$/.test(e.method) ? e.method : "OTHER",
        path: KNOWN_PATHS.has(path) ? path : "other",
        status: e.status,
        ms: Math.round(e.durationMs),
      };
      const tools = (e.tools ?? []).filter((t) => TOOL_NAME.test(t));
      if (tools.length > 0) line.tools = tools;
      if (e.ip !== undefined && e.ip !== "") line.client = tag(e.ip, nowMs);
      write(JSON.stringify(line));
    },
    error(category) {
      write(JSON.stringify({ time: new Date(clock()).toISOString(), error: category }));
    },
  };
}
