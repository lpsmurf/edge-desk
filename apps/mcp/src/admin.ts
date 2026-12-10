#!/usr/bin/env node
// `edge-mcp-admin`: operator CLI for the hosted server (spec 029 FR-019). Reads the usage record and
// reads/writes the block list; nothing else. To see who a user ID is, look it up in the WorkOS
// dashboard (Users): Edge Desk itself stores no email or name.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readBlocklist, writeBlocklist } from "./blocklist.js";
import { REPO_ROOT } from "./env-file.js";
import { readUsageDays } from "./usage-store.js";

export const ADMIN_USAGE = `edge-mcp-admin: operator tools for the hosted MCP server

  usage [--days N] [--top N]   users by tool calls over the last N days (default 7, top 20)
  block <sub>                  block an AuthKit user ID (takes effect within 10 s)
  unblock <sub>                remove a user ID from the block list
  blocked                      list blocked user IDs

Files: EDGE_MCP_USAGE_DIR (default data/hosted-usage/), EDGE_MCP_BLOCKLIST_FILE
(default data/hosted-blocklist.json). Look a user ID up in the WorkOS dashboard (Users).`;

export interface AdminDeps {
  usageDir: string;
  blocklistFile: string;
  out: (line: string) => void;
}

/** AuthKit user IDs are short opaque strings; refuse anything else so the file stays clean. */
const SUB = /^[A-Za-z0-9_|:.@-]{1,256}$/;

const intFlag = (args: string[], name: string, dflt: number): number | null => {
  const i = args.indexOf(name);
  if (i === -1) return dflt;
  const n = Number(args[i + 1]);
  return Number.isInteger(n) && n > 0 && n <= 3650 ? n : null;
};

export async function runAdmin(argv: string[], deps: AdminDeps): Promise<number> {
  const [cmd, ...rest] = argv;
  const { out } = deps;
  switch (cmd) {
    case "usage": {
      const days = intFlag(rest, "--days", 7);
      const top = intFlag(rest, "--top", 20);
      if (days === null || top === null) {
        out("--days and --top take a positive whole number");
        return 2;
      }
      const files = await readUsageDays(deps.usageDir, days);
      const totals = new Map<string, { calls: number; errors: number; limited: number; days: Set<string> }>();
      for (const f of files) {
        for (const [sub, tools] of Object.entries(f.users)) {
          const t = totals.get(sub) ?? { calls: 0, errors: 0, limited: 0, days: new Set<string>() };
          for (const c of Object.values(tools)) {
            t.calls += c.calls;
            t.errors += c.errors;
            t.limited += c.limited;
          }
          t.days.add(f.date);
          totals.set(sub, t);
        }
      }
      const rows = [...totals.entries()]
        .sort((a, b) => b[1].calls - a[1].calls || b[1].limited - a[1].limited || a[0].localeCompare(b[0]))
        .slice(0, top);
      const range = files.length === 0 ? "no usage files" : `${files.at(-1)?.date} .. ${files[0]?.date}`;
      out(`usage over the last ${days} day(s) (${range}); ${totals.size} user(s)`);
      if (rows.length === 0) return 0;
      const width = Math.max(4, ...rows.map(([s]) => s.length));
      out(
        `${"user".padEnd(width)}  ${"calls".padStart(7)}  ${"errors".padStart(7)}  ${"limited".padStart(7)}  days`,
      );
      for (const [sub, t] of rows) {
        out(
          `${sub.padEnd(width)}  ${String(t.calls).padStart(7)}  ${String(t.errors).padStart(7)}  ${String(t.limited).padStart(7)}  ${t.days.size}`,
        );
      }
      return 0;
    }
    case "block":
    case "unblock": {
      const sub = rest[0];
      if (sub === undefined || !SUB.test(sub)) {
        out(`${cmd} needs one AuthKit user ID (e.g. user_01H...)`);
        return 2;
      }
      const subs = readBlocklist(deps.blocklistFile);
      const had = subs.has(sub);
      if (cmd === "block") subs.add(sub);
      else subs.delete(sub);
      await writeBlocklist(deps.blocklistFile, subs);
      out(
        cmd === "block"
          ? `${had ? "already blocked" : "blocked"}: ${sub} (applies within 10 s)`
          : `${had ? "unblocked" : "was not blocked"}: ${sub}`,
      );
      return 0;
    }
    case "blocked": {
      const subs = [...readBlocklist(deps.blocklistFile)].sort();
      out(subs.length === 0 ? "no blocked users" : subs.join("\n"));
      return 0;
    }
    default:
      out(ADMIN_USAGE);
      return cmd === undefined || cmd === "help" || cmd === "--help" ? 0 : 2;
  }
}

const isMain =
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const env = process.env;
  runAdmin(process.argv.slice(2), {
    usageDir: env.EDGE_MCP_USAGE_DIR?.trim() || `${REPO_ROOT}/data/hosted-usage`,
    blocklistFile: env.EDGE_MCP_BLOCKLIST_FILE?.trim() || `${REPO_ROOT}/data/hosted-blocklist.json`,
    out: (line) => process.stdout.write(`${line}\n`),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`edge-mcp-admin: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
