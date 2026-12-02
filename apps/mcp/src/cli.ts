#!/usr/bin/env node
// `edge` CLI over the same handlers as the MCP server. Read-only; never signs.
import { parseArgs } from "node:util";
import { createHandlers } from "./handlers.js";

const USAGE = `usage: edge <command> [--json]
  ideas [--min-edge 0.02]   ranked ideas
  explain <id>              inputs and fees for one idea
  ticket <id>               prepare a ticket (never signs)
  calibration               paper-ledger calibration (not available yet)`;

const fmt = (x: number | null) => (x === null ? "-" : x.toFixed(3));

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      "min-edge": { type: "string" },
      help: { type: "boolean" },
    },
  });
  const [cmd, arg] = positionals;
  if (values.help || !cmd) {
    console.log(USAGE);
    return cmd ? 0 : 2;
  }
  const h = createHandlers();
  const out = (data: unknown, human: () => void) =>
    values.json ? console.log(JSON.stringify(data, null, 2)) : human();

  switch (cmd) {
    case "ideas": {
      const minNetEdge = values["min-edge"] === undefined ? undefined : Number(values["min-edge"]);
      if (minNetEdge !== undefined && !Number.isFinite(minNetEdge))
        throw new Error("--min-edge must be a number");
      const r = await h.listIdeas({ minNetEdge });
      out(r, () => {
        console.log(`# dataMode=${r.dataMode} generated ${r.generatedAt}`);
        for (const n of r.notes) console.log(`# ${n}`);
        for (const i of r.ideas) {
          console.log(
            `${i.id}  ask ${fmt(i.price)}  fair ${fmt(i.fairProbability)}  net ${fmt(i.netEdge)}  ${i.actionable ? "ACTIONABLE" : i.reason}`,
          );
        }
        if (r.ideas.length === 0) console.log("(no ideas)");
      });
      return 0;
    }
    case "explain": {
      if (!arg) throw new Error("usage: edge explain <id>");
      const r = await h.explainIdea({ id: arg });
      out(r, () => console.log(JSON.stringify(r, null, 2)));
      return 0;
    }
    case "ticket": {
      if (!arg) throw new Error("usage: edge ticket <id>");
      const r = await h.prepareTicket({ id: arg });
      out(r, () => console.log(`${r.status}: ${r.reason}`));
      return r.status === "refused" ? 1 : 0;
    }
    case "calibration": {
      const r = await h.ledgerSummary();
      out(r, () => console.log(`not available: ${r.reason}`));
      return 0;
    }
    default:
      console.error(`unknown command "${cmd}"\n${USAGE}`);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`edge: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
