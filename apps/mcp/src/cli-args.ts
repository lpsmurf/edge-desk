import { parseArgs } from "node:util";

export function parseCliArgs(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      "min-edge": { type: "string" },
      slippage: { type: "string" },
      note: { type: "string" },
      "world-json": { type: "string" },
      "positions-json": { type: "string" },
      stake: { type: "string" },
      "ytd-low": { type: "string" },
      "ytd-high": { type: "string" },
      "ytd-source": { type: "string" },
      "ytd-observed-at": { type: "string" },
      print: { type: "boolean", default: false },
      help: { type: "boolean" },
    },
  });
}
