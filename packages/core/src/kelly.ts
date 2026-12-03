// Ported from lpsmurf/polysharp src/sizing/kelly.ts (pre-hackathon code), adapted:
// - no config import; bankroll, fraction and caps are parameters;
// - fee-aware: effective price p' = price + feePerContract, f* = (pFair - p') / (1 - p');
// - new result shape { kellyFull, kellyUsed, stake, contracts }; caps are absolute (maxStake)
//   and relative (maxBankrollShare * bankroll); no pFair bounds check beyond f* <= 0.

export interface SizingParams {
  /** fair probability of the outcome */
  pFair: number;
  /** ask price per contract, in cash (outcome pays 1) */
  price: number;
  /** all-in fee per contract, in cash */
  feePerContract: number;
  bankroll: number;
  /** Kelly multiplier, e.g. 0.25 */
  fraction: number;
  /** absolute stake cap, in cash */
  maxStake: number;
  /** max share of bankroll per position, e.g. 0.05 */
  maxBankrollShare: number;
}

export interface SizingResult {
  /** full Kelly fraction of bankroll (0 when no edge) */
  kellyFull: number;
  /** fraction of bankroll actually used, after fraction and caps */
  kellyUsed: number;
  /** cash to spend */
  stake: number;
  /** stake / (price + fee), not rounded */
  contracts: number;
}

const ZERO: SizingResult = { kellyFull: 0, kellyUsed: 0, stake: 0, contracts: 0 };

function check(name: string, v: number, min: number, max: number): void {
  if (!Number.isFinite(v) || v < min || v > max) {
    throw new RangeError(`sizePosition: ${name} must be finite and in [${min}, ${max}], got ${v}`);
  }
}

/** Throws RangeError on malformed inputs rather than returning a nonsense size (Codex review, 2 Dec). */
export function sizePosition(p: SizingParams): SizingResult {
  check("pFair", p.pFair, 0, 1);
  check("price", p.price, 0, 1);
  check("feePerContract", p.feePerContract, 0, 1);
  check("bankroll", p.bankroll, 0, Number.MAX_VALUE);
  check("fraction", p.fraction, 0, 1);
  check("maxStake", p.maxStake, 0, Number.MAX_VALUE);
  check("maxBankrollShare", p.maxBankrollShare, 0, 1);
  const effective = p.price + p.feePerContract;
  if (!(p.price > 0) || effective >= 1 || p.bankroll <= 0) return ZERO;
  const kellyFull = (p.pFair - effective) / (1 - effective);
  if (!(kellyFull > 0)) return ZERO;

  const scaled = kellyFull * p.fraction;
  const stake = Math.max(0, Math.min(scaled * p.bankroll, p.maxStake, p.maxBankrollShare * p.bankroll));
  if (stake === 0) return { ...ZERO, kellyFull };
  return { kellyFull, kellyUsed: stake / p.bankroll, stake, contracts: stake / effective };
}
