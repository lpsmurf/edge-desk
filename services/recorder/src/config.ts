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
 * WORLD_PROTOCOL_FEE as a number; undefined when unset/empty (ideas then stay "unverified-fees").
 * Throws ConfigError when set but invalid.
 */
export function protocolFeeFromEnv(
  env: Record<string, string | undefined> = process.env,
): number | undefined {
  const raw = env.WORLD_PROTOCOL_FEE;
  if (raw === undefined || raw.trim() === "") return undefined;
  const fee = checkProtocolFee(raw);
  if (typeof fee === "string") throw new ConfigError(fee);
  return fee;
}
