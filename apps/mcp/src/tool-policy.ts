// Which tools each profile exposes (spec 029). The local (stdio) profile exposes every tool; the hosted
// profile is a shared public server, so tools that write the operator's state or spend the operator's
// World API key are off. A tool missing from TOOL_POLICY is off on the hosted server (fail closed).

export type Profile = "local" | "hosted";

/** public = on when hosted; world-live = on only with EDGE_HOSTED_WORLD_LIVE and a key; off = never hosted. */
export type HostedRule = "public" | "world-live" | "off";

export const TOOL_POLICY: Readonly<Record<string, HostedRule>> = {
  evaluate_world_market: "public",
  suggest_world_quotes: "public",
  prepare_world_order: "public",
  check_world_order: "public",
  record_world_fill: "off",
  world_book_exposure: "public",
  list_ideas: "world-live",
  explain_idea: "world-live",
  prepare_ticket: "public",
  open_order_in_wallet: "public",
  ledger_summary: "public",
};

export interface ToolPolicy {
  profile: Profile;
  /** True when the tool is registered for this profile. */
  allows(tool: string): boolean;
}

export const LOCAL_POLICY: ToolPolicy = { profile: "local", allows: () => true };

export function hostedPolicy(opts: {
  worldLive: boolean;
  hasWorldKey: boolean;
  disabledTools: readonly string[];
}): ToolPolicy {
  const disabled = new Set(opts.disabledTools);
  return {
    profile: "hosted",
    allows(tool) {
      if (disabled.has(tool)) return false;
      const rule = TOOL_POLICY[tool];
      if (rule === "public") return true;
      // Fixture ideas are not tradable: without a key the idea tools stay off rather than show them.
      if (rule === "world-live") return opts.worldLive && opts.hasWorldKey;
      return false;
    },
  };
}

export const HOSTED_NOTICE =
  "This is a shared public server: never paste a private key, seed phrase or credential into any tool.";
