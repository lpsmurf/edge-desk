// CLI: save one agent-supplied World MCP reading (spec 011). Validates, then writes it under data/world-mcp/.
// Run: pnpm --filter @edge-desk/recorder world-snapshot --in <file|->   (`-` reads stdin)
// Input JSON: { market, orderbook, read_at } = raw `world_get_markets` (one market) + `world_orderbook` output.
// Writes the original input plus { snapshot, savedAt }. Never overwrites an existing file. No network.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseWorldMcpSnapshot } from "@edge-desk/venue-world";
import { displayPath, worldSnapshotDir } from "./paths.js";

export type SaveResult = { ok: true; path: string } | { ok: false; reason: string };

/** Validate raw input and write it. `dir` and `nowMs` are injectable for tests. */
export async function saveWorldSnapshot(
  input: unknown,
  dir: string = worldSnapshotDir(),
  nowMs: number = Date.now(),
): Promise<SaveResult> {
  const parsed = parseWorldMcpSnapshot(input, { nowMs });
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  const { snapshot } = parsed;
  // Ticker and read_at are validated, but never trust them as a path: keep a conservative character set.
  const readAt = (input as { read_at: string }).read_at.replace(/:/g, "-");
  // Cap at 180 chars so the file name stays well under the 255-byte filesystem limit.
  const name = `${snapshot.ticker}-${readAt}`.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 180);
  const path = resolve(dir, `${name}.json`);
  await mkdir(dir, { recursive: true });
  const body = { ...(input as object), snapshot, savedAt: new Date(nowMs).toISOString() };
  try {
    await writeFile(path, `${JSON.stringify(body, null, 2)}\n`, { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return { ok: false, reason: `${displayPath(path)} already exists; refusing to overwrite` };
    }
    throw err;
  }
  return { ok: true, path };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Run the command. Returns the process exit code. */
export async function runWorldSnapshot(
  argv: string[],
  io: { stdin?: () => Promise<string>; dir?: string; nowMs?: number } = {},
): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { in: { type: "string" } } });
  if (!values.in) {
    console.error("usage: world-snapshot --in <file|->");
    return 1;
  }
  let input: unknown;
  try {
    const text = values.in === "-" ? await (io.stdin ?? readStdin)() : await readFile(values.in, "utf8");
    input = JSON.parse(text);
  } catch (err) {
    console.error(`cannot read input: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const r = await saveWorldSnapshot(input, io.dir, io.nowMs);
  if (!r.ok) {
    console.error(`rejected: ${r.reason}`);
    return 1;
  }
  console.log(`saved ${displayPath(r.path)}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runWorldSnapshot(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
