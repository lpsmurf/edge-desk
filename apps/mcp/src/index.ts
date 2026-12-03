// MCP server and `edge` CLI over the same engine. Prepares tickets; never signs.
// Run: node apps/mcp/dist/index.js  (stdio MCP server)
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

export const PACKAGE = "@edge-desk/mcp";
export { createHandlers } from "./handlers.js";
export { createServer } from "./server.js";

const isMain =
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // stdout is the protocol channel: log to stderr only.
  createServer()
    .connect(new StdioServerTransport())
    .catch((err: unknown) => {
      process.stderr.write(`edge-desk mcp failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
