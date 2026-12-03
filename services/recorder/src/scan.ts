// CLI for one scan (library: run-scan.ts): World markets + Phoenix reference → fair value → ideas.
// Run: pnpm --filter @edge-desk/recorder scan [--fixtures] [--series WXBTC60M,WXBTC15M] [--json]
// Read-only: no orders, no signing, no keys other than WORLD_API_KEY (live mode, from env).
import { parseArgs } from "node:util";
import type { Idea } from "@edge-desk/core";
import { protocolFeeFromEnv } from "./config.js";
import { PARAMS, runScan, SUPPORTED_SERIES } from "./run-scan.js";
import { envelopeErrors } from "./schema.js";

const num = (x: number | null, digits = 3) => (x === null ? "-" : x.toFixed(digits));

function ageSec(idea: Idea, source: string, nowMs: number): string {
  // Live inputs only: static ones (open price) never go stale, so their age is not shown.
  const times = idea.inputs
    .filter((i) => i.source === source && !i.static)
    .map((i) => Date.parse(i.fetchedAt));
  if (times.length === 0) return "-";
  return `${((nowMs - Math.min(...times)) / 1000).toFixed(1)}s`;
}

function printTable(ideas: Idea[], nowMs: number, notes: string[]): void {
  for (const n of notes) console.log(`# ${n}`);
  console.log(
    `# fees: World protocol fee unverified (0 used) unless WORLD_PROTOCOL_FEE is set, platform fee scale ${PARAMS.platformFeeScale}, ` +
      `slippage ${PARAMS.slippagePerContract}/contract; min net edge ${PARAMS.minNetEdge}; scanned ${new Date(nowMs).toISOString()}`,
  );
  const header = [
    "ticker",
    "out",
    "ask",
    "fair",
    "gross",
    "fees",
    "net",
    "stake",
    "reason",
    "phx age",
    "world age",
  ];
  const rows = ideas.map((i) => [
    i.marketTicker,
    i.outcome,
    num(i.price),
    num(i.fairProbability),
    num(i.grossEdge),
    num(i.fees.total),
    num(i.netEdge),
    i.suggestedStakeCash.toFixed(2),
    i.reason,
    ageSec(i, "phoenix", nowMs),
    ageSec(i, "world", nowMs),
  ]);
  const widths = header.map((h, c) => Math.max(h.length, ...rows.map((r) => (r[c] ?? "").length)));
  const fmt = (r: string[]) => r.map((v, c) => v.padEnd(widths[c] ?? 0)).join("  ");
  console.log(fmt(header));
  for (const r of rows) console.log(fmt(r));
  if (ideas.length === 0) console.log("(no markets)");
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      fixtures: { type: "boolean", default: false },
      series: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const series = values.series
    ? values.series
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : SUPPORTED_SERIES;

  // Throws ScanError when every World series failed: exit 1 via the handler below.
  const protocolFee = protocolFeeFromEnv();
  const envelope = await runScan({
    fixtures: values.fixtures,
    series,
    ...(protocolFee === undefined ? {} : { protocolFeePerContract: protocolFee }),
  });
  const nowMs = Date.parse(envelope.generatedAt);

  if (values.json) {
    const errors = envelopeErrors(JSON.parse(JSON.stringify(envelope)));
    if (errors.length > 0) {
      process.stderr.write(`schema: ${errors.join("; ")}\n`);
      return 1;
    }
    console.log(JSON.stringify(envelope, null, 2));
  } else {
    const failures = [
      ...envelope.coverage.failed.map((f) => `World series ${f.series} FAILED: ${f.error}`),
      ...envelope.errors.map(
        (e) =>
          `${{ world: "World", phoenix: `Phoenix ${e.asset}`, pricing: "Pricing" }[e.source]} FAILED: ${e.error}`,
      ),
    ];
    printTable(envelope.ideas, nowMs, [...envelope.notes, ...failures]);
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`scan failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
