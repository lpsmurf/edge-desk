// Tool handlers shared by the MCP server and the `edge` CLI. Read-only: nothing here signs or submits.
import type { DataMode, Idea } from "@edge-desk/core";
import { type Envelope, runScan } from "@edge-desk/recorder";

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

export type ListIdeasResult = Meta & { notes: string[]; count: number; ideas: Idea[] };

export type ExplainIdeaResult = Meta & { idea: Idea; notes: string[] };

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

export interface LedgerSummaryResult {
  available: false;
  reason: string;
}

export interface Handlers {
  listIdeas(input?: ListIdeasInput): Promise<ListIdeasResult>;
  explainIdea(input: { id: string }): Promise<ExplainIdeaResult>;
  prepareTicket(input: PrepareTicketInput): Promise<PrepareTicketResult>;
  ledgerSummary(): Promise<LedgerSummaryResult>;
}

const ORDER_BUILDER_PENDING = "order builder lands in spec 003";

export function createHandlers(source: ScanSource = defaultSource): Handlers {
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
      return { available: false, reason: "paper ledger lands in a later spec" };
    },
  };
}
