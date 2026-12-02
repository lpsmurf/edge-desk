import {
  type Authority,
  baseUnitsToBaseLotsWithMarketParams,
  createPhoenixClient,
  flight,
  type InstructionsWithAccountsAndData,
  type PhoenixClient,
  type Symbol as PhoenixSymbol,
  Side,
  type TraderStateSnapshot,
  ticksToUsdWithMarketParams,
} from "@ellipsis-labs/rise";
import {
  type Address,
  address,
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { normaliseMarketStats } from "./client.js";

/**
 * Unsigned Phoenix market orders (spec 003, US2).
 *
 * Builds a v0 transaction with the trader's wallet as fee payer and a recent blockhash, and returns
 * it as base64 for the user's wallet to sign. Nothing here accepts, reads or creates a private key,
 * and nothing signs or sends (constitution I, V).
 */

export const DEFAULT_PHOENIX_API_URL = "https://perp-api.phoenix.trade";
export const DEFAULT_SOLANA_RPC_URL = "https://api.mainnet-beta.solana.com";

export type PhoenixOrderErrorCode =
  | "account-not-activated"
  | "unknown-symbol"
  | "market-inactive"
  | "invalid-input"
  | "builder-unavailable"
  | "api-error"
  | "rpc-error";

/** Typed failure. A build either returns a whole transaction or throws this; never a partial one. */
export class PhoenixOrderError extends Error {
  readonly code: PhoenixOrderErrorCode;
  /** For "account-not-activated": what the user has to do first. */
  readonly onboarding: string | undefined;

  constructor(code: PhoenixOrderErrorCode, message: string, onboarding?: string) {
    super(message);
    this.name = "PhoenixOrderError";
    this.code = code;
    this.onboarding = onboarding;
  }
}

export const PHOENIX_ONBOARDING =
  "This wallet has no active Phoenix trader account. Activate it once on phoenix.trade (no referral " +
  "code needed), or through POST /v1/exchange/build-register-ixs then /v1/exchange/send-register-ixs, " +
  "deposit USDC, then build the order again.";

export type OrderSide = "long" | "short";

export interface FlightBuilder {
  /** Builder authority registered with Flight (public key). */
  authority: string;
  builderPdaIndex?: number;
  builderSubaccountIndex?: number;
}

export interface BuildMarketOrderInput {
  /** Trader wallet (public key). Pays the fee and signs in the wallet; never a private key. */
  authority: string;
  symbol: string;
  side: OrderSide;
  /** Order size in base units (e.g. SOL). Rounded down to the market's lot size. */
  baseUnits: number | string;
  /** Worst acceptable fill vs mark, in bps (1–5000). The order fills in full within it or not at all. */
  maxSlippageBps: number;
  /** Route through Flight (beta) and pay this builder's registered fee. */
  builder?: FlightBuilder;
}

export interface PhoenixOrderOptions {
  apiUrl?: string;
  rpcUrl?: string;
  /** Compute-unit limit for the transaction; defaults to {@link DEFAULT_COMPUTE_UNIT_LIMIT}. */
  computeUnitLimit?: number;
}

/**
 * A Phoenix market order does not fit Solana's default 200k CU per instruction (the spike hit
 * "exceeded CUs meter"); a one-lot SOL order used ~498k CU on 2 Dec 2026, so the default keeps
 * headroom for orders that walk more of the book.
 */
export const DEFAULT_COMPUTE_UNIT_LIMIT = 800_000;
export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";

/** ComputeBudget SetComputeUnitLimit: discriminator 2, then u32 little-endian units. No accounts. */
export function computeUnitLimitIx(units: number): InstructionsWithAccountsAndData {
  if (!Number.isInteger(units) || units < 1 || units > 1_400_000) {
    throw new PhoenixOrderError("invalid-input", "computeUnitLimit must be an integer in [1, 1400000]");
  }
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: address(COMPUTE_BUDGET_PROGRAM_ID), accounts: [], data };
}

export interface MarketOrderSummary {
  symbol: string;
  side: OrderSide;
  /** Size after rounding down to the lot size. */
  baseUnits: number;
  baseLots: string;
  markPriceUsd: number;
  /** ISO time of the Phoenix mark used for the price limit. */
  markFetchedAt: string;
  /** On-chain price limit, snapped to the tick grid inside the slippage bound. */
  worstPriceUsd: number;
  maxSlippageBps: number;
  /** baseUnits × mark; the fill is within maxSlippageBps of it. */
  notionalUsd: number;
  /**
   * Phoenix taker fee on notionalUsd at the market's base rate. Trader-specific fee multipliers
   * (Phoenix reports some as 0) are ignored, so this is an upper bound (constitution III).
   */
  takerFeeUsd: number;
  takerFeeRate: number;
  builderFeeUsd: number;
  builderBps: number;
  /** True when routed through Flight (beta). */
  flight: boolean;
  feePayer: string;
  recentBlockhash: string;
  lastValidBlockHeight: string;
  source: "phoenix";
  /** ISO time the transaction was built. */
  builtAt: string;
}

export interface UnsignedOrderTx {
  /** Unsigned v0 transaction, wire format, base64. */
  txBase64: string;
  summary: MarketOrderSummary;
}

/** Price limit for a market order: mark moved against the trader by `bps`. */
export function worstPriceUsd(markPriceUsd: number, side: OrderSide, bps: number): number {
  if (!Number.isFinite(markPriceUsd) || markPriceUsd <= 0) {
    throw new PhoenixOrderError("invalid-input", "mark price must be finite and > 0");
  }
  if (!Number.isFinite(bps) || bps < 1 || bps > 5000) {
    throw new PhoenixOrderError("invalid-input", "maxSlippageBps must be in [1, 5000]");
  }
  return side === "long" ? markPriceUsd * (1 + bps / 10_000) : markPriceUsd * (1 - bps / 10_000);
}

/**
 * Whether a trader state snapshot allows placing a market order now. "cold" accounts can trade
 * via cold activation; "uninitialized" (never registered) and frozen accounts cannot.
 */
export function canPlaceMarketOrder(snapshot: Pick<TraderStateSnapshot, "capabilities">): boolean {
  const access = snapshot.capabilities.capabilities.placeMarketOrder;
  return access.immediate || access.viaColdActivation;
}

/** Compile instructions into an unsigned v0 transaction (one empty signature slot per signer). */
export function assembleUnsignedTx(params: {
  feePayer: string;
  instructions: readonly InstructionsWithAccountsAndData[];
  blockhash: string;
  lastValidBlockHeight: bigint;
}): string {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(params.feePayer), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: params.blockhash as Blockhash, lastValidBlockHeight: params.lastValidBlockHeight },
        m,
      ),
    (m) => appendTransactionMessageInstructions(params.instructions, m),
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

export interface DecodedTx {
  version: number | "legacy";
  feePayer: string;
  recentBlockhash: string;
  signatureSlots: number;
  /** True when every signature slot is still empty (all zero bytes). */
  unsigned: boolean;
  /** Program id of each top-level instruction, in order. */
  programIds: string[];
}

/** Decode a wire transaction enough to check who pays, that nothing is signed, and which programs run. */
export function decodeTx(txBase64: string): DecodedTx {
  const bytes = getBase64Encoder().encode(txBase64);
  const tx = getTransactionDecoder().decode(bytes);
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (msg.version === 1) throw new PhoenixOrderError("invalid-input", "v1 transactions are not supported");
  const sigs = Object.values(tx.signatures);
  const keys = msg.staticAccounts as readonly Address[];
  return {
    version: msg.version,
    feePayer: String(keys[0]),
    recentBlockhash: msg.lifetimeToken,
    signatureSlots: sigs.length,
    unsigned: sigs.every((s) => s === null || s.every((b) => b === 0)),
    programIds: msg.instructions.map((ix) => String(keys[ix.programAddressIndex])),
  };
}

function wrap<T>(code: "api-error" | "rpc-error", what: string, p: Promise<T>): Promise<T> {
  return p.catch((err: unknown) => {
    if (err instanceof PhoenixOrderError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new PhoenixOrderError(code, `${what} failed: ${detail}`);
  });
}

function parseAuthority(value: string, field: string): Address {
  try {
    return address(value);
  } catch {
    throw new PhoenixOrderError("invalid-input", `${field} is not a valid Solana address`);
  }
}

/** Build an unsigned Phoenix market order for `authority`'s default cross-margin account. */
export async function buildMarketOrderTx(
  input: BuildMarketOrderInput,
  options: PhoenixOrderOptions = {},
): Promise<UnsignedOrderTx> {
  const authority = parseAuthority(input.authority, "authority");
  if (input.side !== "long" && input.side !== "short") {
    throw new PhoenixOrderError("invalid-input", "side must be 'long' or 'short'");
  }
  // Validates bps before any network call.
  worstPriceUsd(1, input.side, input.maxSlippageBps);
  const builderAuthority = input.builder
    ? parseAuthority(input.builder.authority, "builder.authority")
    : null;
  const rpcUrl = options.rpcUrl ?? DEFAULT_SOLANA_RPC_URL;
  const cuIx = computeUnitLimitIx(options.computeUnitLimit ?? DEFAULT_COMPUTE_UNIT_LIMIT);

  const client: PhoenixClient = createPhoenixClient({
    apiUrl: options.apiUrl ?? DEFAULT_PHOENIX_API_URL,
    rpcUrl,
    ws: false,
    ...(builderAuthority
      ? {
          flight: {
            builderAuthority: builderAuthority as Authority,
            builderPdaIndex: input.builder?.builderPdaIndex ?? 0,
            builderSubaccountIndex: input.builder?.builderSubaccountIndex ?? 0,
          },
        }
      : {}),
  });
  try {
    await wrap("api-error", "Phoenix exchange metadata", client.exchange.ready());
    const market = client.exchange.market(input.symbol);
    if (!market) throw new PhoenixOrderError("unknown-symbol", `Unknown Phoenix market '${input.symbol}'`);
    if (market.marketStatus !== "active") {
      throw new PhoenixOrderError(
        "market-inactive",
        `Phoenix market ${input.symbol} is ${market.marketStatus}`,
      );
    }
    const unitParams = { tickSize: market.tickSize, baseLotsDecimals: market.baseLotsDecimals };

    let baseLots: bigint;
    try {
      baseLots = baseUnitsToBaseLotsWithMarketParams(input.baseUnits, unitParams);
    } catch {
      throw new PhoenixOrderError("invalid-input", "baseUnits must be a non-negative decimal");
    }
    if (baseLots <= 0n) {
      throw new PhoenixOrderError("invalid-input", `baseUnits is below one lot of ${input.symbol}`);
    }
    const baseUnits = Number(baseLots) / 10 ** market.baseLotsDecimals;

    const [trader, stats] = await Promise.all([
      wrap(
        "api-error",
        "Phoenix trader state",
        client.api.traders().getTraderStateSnapshot(authority, { traderPdaIndex: 0 }),
      ),
      wrap("api-error", "Phoenix market stats", client.api.markets().getLatestMarketStats(input.symbol)),
    ]);
    if (!canPlaceMarketOrder(trader.snapshot)) {
      throw new PhoenixOrderError(
        "account-not-activated",
        `Phoenix trader account for ${authority} is ${trader.snapshot.capabilities.state}`,
        PHOENIX_ONBOARDING,
      );
    }
    const mark = normaliseMarketStats(stats, input.symbol);

    let builderBps = 0;
    if (builderAuthority) {
      const state = await flight
        .fetchBuilderState({
          client: { fetchAccount: (a) => client.rpc.accounts.fetchAccount(a) },
          authority: builderAuthority as Authority,
          phoenixProgramAddress: client.pda.getProgramAddress(),
          skipCache: true,
        })
        .catch((err: unknown) => {
          const detail = err instanceof Error ? err.message : String(err);
          throw new PhoenixOrderError("builder-unavailable", `Flight builder state not readable: ${detail}`);
        });
      if (!state.isActive) {
        throw new PhoenixOrderError("builder-unavailable", "Flight builder is not active");
      }
      builderBps = Number(state.feeBps);
    }

    const limitUsd = worstPriceUsd(mark.markPrice, input.side, input.maxSlippageBps);
    const side = input.side === "long" ? Side.Bid : Side.Ask;
    const orderPacket = await client.orderPackets.buildMarketOrderPacket({
      symbol: input.symbol,
      side,
      baseUnits: input.baseUnits,
      priceLimitUsd: limitUsd,
    });
    if (orderPacket.priceInTicks === null) {
      throw new PhoenixOrderError("invalid-input", "order has no price limit");
    }
    const ix = await client.ixs.buildPlaceMarketOrder({
      authority: authority as Authority,
      symbol: input.symbol as PhoenixSymbol,
      orderPacket,
      traderPdaIndex: 0,
      traderSubaccountIndex: 0,
    });

    const { value: latest } = await wrap(
      "rpc-error",
      "getLatestBlockhash",
      createSolanaRpc(rpcUrl).getLatestBlockhash({ commitment: "confirmed" }).send(),
    );
    const txBase64 = assembleUnsignedTx({
      feePayer: authority,
      instructions: [cuIx, ix],
      blockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight,
    });

    const notionalUsd = baseUnits * mark.markPrice;
    const takerFeeRate = market.takerFee;
    return {
      txBase64,
      summary: {
        symbol: input.symbol,
        side: input.side,
        baseUnits,
        baseLots: baseLots.toString(),
        markPriceUsd: mark.markPrice,
        markFetchedAt: mark.fetchedAt,
        worstPriceUsd: ticksToUsdWithMarketParams(orderPacket.priceInTicks, unitParams),
        maxSlippageBps: input.maxSlippageBps,
        notionalUsd,
        takerFeeUsd: notionalUsd * takerFeeRate,
        takerFeeRate,
        builderFeeUsd: (notionalUsd * builderBps) / 10_000,
        builderBps,
        flight: builderAuthority !== null,
        feePayer: authority,
        recentBlockhash: latest.blockhash,
        lastValidBlockHeight: latest.lastValidBlockHeight.toString(),
        source: "phoenix",
        builtAt: new Date().toISOString(),
      },
    };
  } finally {
    client.dispose();
  }
}
