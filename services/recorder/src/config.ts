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

/** Upper bound for EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT, shared with the MCP World-order tools. */
export const MAX_WORLD_PROTOCOL_FEE_PER_CONTRACT = 0.1;

/**
 * World's protocol fee per contract as a number; undefined when unset/empty (ideas then stay
 * "unverified-fees"). EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT is the one documented setting (0 to
 * MAX_WORLD_PROTOCOL_FEE_PER_CONTRACT), so the scan and the MCP World-order tools price with the same
 * fee. The older WORLD_PROTOCOL_FEE is still read when that is unset; when both are set they must agree.
 * Throws ConfigError when set but invalid, or when the two disagree.
 */
export function protocolFeeFromEnv(
  env: Record<string, string | undefined> = process.env,
): number | undefined {
  const set = (v: string | undefined): v is string => v !== undefined && v.trim() !== "";
  const edgeRaw = env.EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT;
  const legacyRaw = env.WORLD_PROTOCOL_FEE;
  let edge: number | undefined;
  if (set(edgeRaw)) {
    const n = Number(edgeRaw);
    if (!Number.isFinite(n) || n < 0 || n > MAX_WORLD_PROTOCOL_FEE_PER_CONTRACT) {
      throw new ConfigError(
        `EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT must be a number between 0 and ${MAX_WORLD_PROTOCOL_FEE_PER_CONTRACT} (cash per contract), got "${edgeRaw}"`,
      );
    }
    edge = n;
  }
  if (!set(legacyRaw)) return edge;
  const fee = checkProtocolFee(legacyRaw);
  if (typeof fee === "string") throw new ConfigError(fee);
  if (edge !== undefined && edge !== fee) {
    throw new ConfigError(
      `WORLD_PROTOCOL_FEE (${fee}) and EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT (${edge}) disagree; set only EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT`,
    );
  }
  return fee;
}
