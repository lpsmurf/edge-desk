#!/usr/bin/env node
// `edge` CLI over the same handlers as the MCP server. Read-only; never signs.
import { parseArgs } from "node:util";
import { ideaRow } from "./format.js";
import { createHandlers } from "./handlers.js";

const USAGE = `usage: edge <command> [--json]
  ideas [--min-edge 0.02]   ranked ideas
  explain <id>              inputs and fees for one idea
  ticket <id>               prepare a ticket (never signs)
  calibration               ledger report: calibration, paper entries, basis
exit codes: 0 ok, 1 error or refused, 2 usage, 3 unavailable (e.g. no ledger yet)`;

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
    return values.help ? 0 : 2;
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
        for (const f of r.coverage.failed)
          console.log(`# WARNING World series ${f.series} FAILED: ${f.error}`);
        for (const e of r.errors)
          console.log(
            `# WARNING ${e.source === "world" ? "World" : `Phoenix ${e.asset}`} FAILED: ${e.error}`,
          );
        const nowMs = Date.now();
        for (const i of r.ideas) console.log(ideaRow(i, nowMs));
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
      out(r, () => console.log(`${r.status}: ${"reason" in r ? r.reason : r.description}`));
      return r.status === "refused" ? 1 : 3;
    }
    case "calibration": {
      const r = await h.ledgerSummary();
      out(r, () =>
        console.log(r.available ? r.report : `not available: ${r.reason}\ncreate it with: ${r.command}`),
      );
      return r.available ? 0 : 3;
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
