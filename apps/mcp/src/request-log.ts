// The only logger the hosted server uses (spec 029 FR-009). It takes fixed fields, never a request body,
// tool arguments, results, headers or wallet data, so nothing sensitive can reach a log line by accident.
import { createHmac, randomBytes } from "node:crypto";

export interface RequestLogEntry {
  kind: "http" | "tool";
  /** Client tag from clientTagger, never the raw IP. */
  client: string;
  method?: string;
  path?: string;
  status?: number;
  tool?: string;
  outcome?: "ok" | "error" | "limited" | "timeout";
  ms: number;
}

export type LogSink = (line: string) => void;

export const stderrSink: LogSink = (line) => {
  process.stderr.write(`${line}\n`);
};

const PATHS = new Set(["/mcp", "/healthz"]);
const TOOL = /^[a-z_]{1,64}$/;

/** Serialises only the known fields, each constrained to a safe shape. */
export function formatLogLine(e: RequestLogEntry, nowMs: number = Date.now()): string {
  const out: Record<string, string | number> = {
    t: new Date(nowMs).toISOString(),
    kind: e.kind,
    client: /^[0-9a-f]{1,32}$/.test(e.client) ? e.client : "invalid",
    ms: Math.max(0, Math.round(e.ms)),
  };
  if (e.method !== undefined) out.method = /^[A-Z]{1,10}$/.test(e.method) ? e.method : "OTHER";
  if (e.path !== undefined) out.path = PATHS.has(e.path) ? e.path : "other";
  if (e.status !== undefined) out.status = e.status;
  if (e.tool !== undefined) out.tool = TOOL.test(e.tool) ? e.tool : "unknown";
  if (e.outcome !== undefined) out.outcome = e.outcome;
  return JSON.stringify(out);
}

export function createRequestLog(sink: LogSink = stderrSink, clock: () => number = Date.now) {
  return (e: RequestLogEntry) => sink(formatLogLine(e, clock()));
}

/**
 * HMAC of the client IP under a random key that rotates every rotateMs and is never written anywhere:
 * the tag groups one client's lines for a day without storing who the client is.
 */
export function createClientTagger(
  rotateMs = 24 * 60 * 60_000,
  clock: () => number = Date.now,
): (ip: string) => string {
  let key = randomBytes(32);
  let since = clock();
  return (ip) => {
    const nowMs = clock();
    if (nowMs - since >= rotateMs) {
      key = randomBytes(32);
      since = nowMs;
    }
    return createHmac("sha256", key).update(ip).digest("hex").slice(0, 16);
  };
}
