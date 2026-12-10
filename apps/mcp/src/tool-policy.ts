// Which tools each profile registers (spec 029 tool table). Pure. A tool missing from this table is
// off on the hosted server: adding a tool to server.ts without an entry here never exposes it publicly
// (and the policy test fails until it has one).
import type { Profile } from "./hosted-config.js";

/** on = registered; off = never registered on the hosted server; world-live = only with EDGE_HOSTED_WORLD_LIVE. */
export type HostedMode = "on" | "off" | "world-live";

export const TOOL_POLICY: Readonly<Record<string, { hosted: HostedMode; why: string }>> = Object.freeze({
  evaluate_world_market: { hosted: "on", why: "reads and evaluates; the agent passes World data" },
  suggest_world_quotes: { hosted: "on", why: "advisory numbers only" },
  prepare_world_order: { hosted: "on", why: "returns order arguments for PayBox, never submits" },
  check_world_order: { hosted: "on", why: "re-check only" },
  world_book_exposure: { hosted: "on", why: "read-only; wallet address never logged" },
  prepare_ticket: { hosted: "on", why: "unsigned Phoenix transaction; the user signs in their wallet" },
  open_order_in_wallet: { hosted: "on", why: "builds a link to the web app" },
  ledger_summary: { hosted: "on", why: "calibration ledger shipped with the deploy; no paper ledger" },
  list_ideas: { hosted: "world-live", why: "live mode uses Edge Desk's World API key for everyone" },
  explain_idea: { hosted: "world-live", why: "live mode uses Edge Desk's World API key for everyone" },
  record_world_fill: { hosted: "off", why: "writes the operator's paper ledger" },
});

export interface ToolPolicy {
  profile: Profile;
  /** Tool names to register. */
  tools: ReadonlySet<string>;
  /** Appended to every tool description (hosted: the shared-server warning). */
  descriptionSuffix: string;
  /** Per tool call deadline in ms (hosted only). */
  deadlineMs?: number;
}

export const HOSTED_DESCRIPTION_SUFFIX = "This is a shared public server; never paste a key or seed phrase.";

/**
 * The tools a profile registers. Local: every tool in the table (stdio is unchanged). Hosted: the
 * table's "on" tools, plus list_ideas/explain_idea when worldLive, minus the kill switch list.
 */
export function toolsFor(
  profile: Profile,
  opts: { worldLive?: boolean; disabledTools?: ReadonlySet<string> } = {},
): Set<string> {
  const out = new Set<string>();
  for (const [name, p] of Object.entries(TOOL_POLICY)) {
    if (profile === "local") out.add(name);
    else if (p.hosted === "on" || (p.hosted === "world-live" && opts.worldLive === true)) out.add(name);
  }
  if (profile === "hosted") for (const name of opts.disabledTools ?? []) out.delete(name);
  return out;
}

export function hostedPolicy(opts: {
  worldLive: boolean;
  disabledTools: ReadonlySet<string>;
  deadlineMs: number;
}): ToolPolicy {
  return {
    profile: "hosted",
    tools: toolsFor("hosted", opts),
    descriptionSuffix: HOSTED_DESCRIPTION_SUFFIX,
    deadlineMs: opts.deadlineMs,
  };
}
