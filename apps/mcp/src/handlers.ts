// Tool handlers shared by the MCP server and the `edge` CLI. Read-only: nothing here signs or submits.
import { type DataMode, type Idea, type LedgerSummary, parseLedger, summarizeLedger } from "@edge-desk/core";
import {
  CALIBRATE_COMMAND,
  type Coverage,
  calibrationLedgerPath,
  type Envelope,
  formatReport,
  paperLedgerPath,
  readLedgerText,
  runScan,
  type SourceError,
} from "@edge-desk/recorder";

/** Where ideas come from; injected so tests need no network. */
export type ScanSource = () => Promise<Envelope>;

/** Fixtures unless WORLD_API_KEY is set (live mode). */
export const defaultSource: ScanSource = () => runScan({ fixtures: !process.env.WORLD_API_KEY });

export interface Meta {
  dataMode: DataMode;
  generatedAt: string;
}

export interface ListIdeasInput {
  minNetEdge?: number | undefined;
  actionableOnly?: boolean | undefined;
  limit?: number | undefined;
}

export type ListIdeasResult = Meta & {
  notes: string[];
  /** partial failures: series/assets that could not be read */
  coverage: Coverage;
  errors: SourceError[];
  count: number;
  ideas: Idea[];
};

export type ExplainIdeaResult = Meta & { idea: Idea; notes: string[] };

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** True for a canonical Solana public key: base58 that decodes to exactly 32 bytes. */
export function isSolanaAddress(s: string): boolean {
  if (s.length < 32 || s.length > 44) return false;
  let n = 0n;
  for (const ch of s) {
    const d = B58.indexOf(ch);
    if (d < 0) return false;
    n = n * 58n + BigInt(d);
  }
  const lead = s.length - s.replace(/^1+/, "").length;
  const hex = n === 0n ? "" : n.toString(16);
  const bytes = lead + Math.ceil(hex.length / 2);
  return bytes === 32;
}

export interface PhoenixOrderInput {
  symbol: string;
  side: "buy" | "sell";
  baseUnits: number;
  authority: string;
}

export interface PrepareTicketInput {
  id?: string | undefined;
  phoenix?: PhoenixOrderInput | undefined;
}

export type PrepareTicketResult =
  | { status: "unavailable"; reason: string }
  | { status: "refused"; reason: string; dataMode?: DataMode };

/** Ledger files the summary reads; injected so tests need no real data dir. */
export interface LedgerPaths {
  /** Calibration backtest points (required: without it there is nothing to summarize). */
  calibration: string;
  /** Paper entries written by `record` (optional). */
  paper: string;
}

export const defaultLedgerPaths = (): LedgerPaths => ({
  calibration: calibrationLedgerPath(),
  paper: paperLedgerPath(),
});

export type LedgerSummaryResult =
  | {
      available: true;
      generatedAt: string;
      /** Ledger files the numbers were computed from. */
      sources: string[];
      /** Unreadable lines skipped while parsing (files are never modified). */
      skippedLines: number;
      summary: LedgerSummary;
      /** The same text `pnpm --filter @edge-desk/recorder report` prints. */
      report: string;
    }
  | { available: false; reason: string; command: string };

export interface Handlers {
  listIdeas(input?: ListIdeasInput): Promise<ListIdeasResult>;
  explainIdea(input: { id: string }): Promise<ExplainIdeaResult>;
  prepareTicket(input: PrepareTicketInput): Promise<PrepareTicketResult>;
  ledgerSummary(): Promise<LedgerSummaryResult>;
}

const ORDER_BUILDER_PENDING = "order builder lands in spec 003";

export function createHandlers(
  source: ScanSource = defaultSource,
  ledgerPaths: () => LedgerPaths = defaultLedgerPaths,
): Handlers {
  const find = async (id: string) => {
    const env = await source();
    const idea = env.ideas.find((i) => i.id === id);
    if (!idea) throw new Error(`no idea with id "${id}" in the current scan`);
    return { env, idea };
  };

  return {
    async listIdeas({ minNetEdge, actionableOnly, limit } = {}) {
      const env = await source();
      let ideas = env.ideas;
      if (actionableOnly) ideas = ideas.filter((i) => i.actionable);
      if (minNetEdge !== undefined)
        ideas = ideas.filter((i) => i.netEdge !== null && i.netEdge >= minNetEdge);
      if (limit !== undefined) ideas = ideas.slice(0, limit);
      return {
        dataMode: env.dataMode,
        generatedAt: env.generatedAt,
        notes: env.notes,
        coverage: env.coverage,
        errors: env.errors,
        count: ideas.length,
        ideas,
      };
    },

    async explainIdea({ id }) {
      const { env, idea } = await find(id);
      return { dataMode: env.dataMode, generatedAt: env.generatedAt, notes: env.notes, idea };
    },

    async prepareTicket({ id, phoenix }) {
      if (id !== undefined && phoenix !== undefined) {
        return { status: "refused", reason: "pass either id or phoenix, not both" };
      }
      if (phoenix) return { status: "unavailable", reason: ORDER_BUILDER_PENDING };
      if (id === undefined) return { status: "refused", reason: "pass an idea id or a phoenix order" };
      const { env, idea } = await find(id);
      if (env.dataMode === "fixture" || idea.dataMode === "fixture") {
        return {
          status: "refused",
          dataMode: "fixture",
          reason:
            "fixture idea: built from hand-made World data, never tradable (set WORLD_API_KEY for live data)",
        };
      }
      if (!idea.actionable) {
        return {
          status: "refused",
          dataMode: idea.dataMode,
          reason: `idea is not actionable (${idea.reason})`,
        };
      }
      return { status: "unavailable", reason: ORDER_BUILDER_PENDING };
    },

    async ledgerSummary() {
      const paths = ledgerPaths();
      const calibration = await readLedgerText(paths.calibration);
      if (calibration === "") {
        return {
          available: false,
          reason: `no calibration ledger at ${paths.calibration} (missing or empty); no performance claim without ledger entries`,
          command: CALIBRATE_COMMAND,
        };
      }
      const paper = await readLedgerText(paths.paper);
      const sources = paper === "" ? [paths.calibration] : [paths.calibration, paths.paper];
      const { events, skipped } = parseLedger(paper === "" ? calibration : `${calibration}\n${paper}`);
      const summary = summarizeLedger(events);
      return {
        available: true,
        generatedAt: new Date().toISOString(),
        sources,
        skippedLines: skipped.length,
        summary,
        report: formatReport(summary, skipped.length, sources.join(" + ")),
      };
    },
  };
}
