// MCP server and `edge` CLI over the same engine. Prepares tickets; never signs.
// Run: node apps/mcp/dist/index.js  (stdio MCP server; serves 2026-07-28 and 2025-era clients)
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadLocalEnvAtStartup } from "./env-file.js";
import { createHandlers } from "./handlers.js";
import { createRateLimiter, rateLimitFromEnv } from "./rate-limit.js";
import { createServer } from "./server.js";

export const PACKAGE = "@edge-desk/mcp";
export { createHandlers } from "./handlers.js";
export { createRateLimiter, rateLimitFromEnv } from "./rate-limit.js";
export { createServer } from "./server.js";

const isMain =
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // stdout is the protocol channel: anything a dependency logs goes to stderr instead.
  const toStderr = (...args: unknown[]) => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  // Local settings from the repo-root .env (gitignored); the client's own env wins.
  loadLocalEnvAtStartup();
  // Stores and rate limits live outside the factory: every server instance shares them.
  const handlers = createHandlers();
  const limiter = createRateLimiter(rateLimitFromEnv(process.env));
  serveStdio(() => createServer(handlers, limiter), {
    onerror: (err) => process.stderr.write(`edge-desk mcp error: ${err.message}\n`),
  });
}
