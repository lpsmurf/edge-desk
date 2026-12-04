// Shared env config for scan callers (web, MCP, CLI). Read-only; never touches keys.

/** Raised for an invalid configured value (distinct from "unset"). */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** A World contract pays at most 1 cash unit, so a per-contract fee above this is a typo. */
export const MAX_PROTOCOL_FEE = 1;

/** Validated protocol fee (cash per contract) for non-empty text, or an error message. */
export function checkProtocolFee(raw: string, label = "WORLD_PROTOCOL_FEE"): number | string {
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n) || n < 0 || n > MAX_PROTOCOL_FEE) {
    return `${label} must be a number between 0 and ${MAX_PROTOCOL_FEE} (cash per contract), got "${raw}"`;
  }
  return n;
}

/**
 * World's protocol fee per contract as a number; undefined when unset/empty (ideas then stay
 * "unverified-fees"). Reads WORLD_PROTOCOL_FEE, falling back to EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT
 * (the setting the MCP World-order tools use), so one setting in .env covers the scan too.
 * Throws ConfigError when set but invalid.
 */
export function protocolFeeFromEnv(
  env: Record<string, string | undefined> = process.env,
): number | undefined {
  const own = env.WORLD_PROTOCOL_FEE;
  const useOwn = own !== undefined && own.trim() !== "";
  const raw = useOwn ? own : env.EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT;
  if (raw === undefined || raw.trim() === "") return undefined;
  const fee = checkProtocolFee(raw, useOwn ? "WORLD_PROTOCOL_FEE" : "EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT");
  if (typeof fee === "string") throw new ConfigError(fee);
  return fee;
}
