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
import { DEFAULT_TIMEOUT_MS, normaliseMarketStats, withDeadline } from "./client.js";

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
  | "stale-market-data"
  | "ticket-expired"
  | "order-build-failed"
  | "api-error"
  | "rpc-error";

/** Stable public messages. Upstream text, URLs and response bodies never reach `message`. */
export const PHOENIX_ORDER_ERROR_MESSAGES: Record<PhoenixOrderErrorCode, string> = {
  "account-not-activated": "This wallet has no active Phoenix trader account.",
  "unknown-symbol": "Unknown Phoenix market.",
  "market-inactive": "This Phoenix market is not trading right now.",
  "invalid-input": "Invalid order input.",
  "builder-unavailable": "Flight routing is unavailable or its fee does not match the approved rate.",
  "stale-market-data": "Phoenix market data is too old or from the future; refresh and try again.",
  "ticket-expired": "This order ticket has expired; build it again.",
  "order-build-failed": "Could not build the Phoenix order.",
  "api-error": "The Phoenix API is unavailable.",
  "rpc-error": "The Solana RPC is unavailable.",
};

/**
 * Typed failure. A build either returns a whole transaction or throws this; never a partial one.
 * `message` is a stable public text (custom text only for our own input validation); the raw
 * upstream error, if any, sits in a non-enumerable `cause` for server logs only.
 */
export class PhoenixOrderError extends Error {
  readonly code: PhoenixOrderErrorCode;
  /** For "account-not-activated": what the user has to do first. */
  readonly onboarding: string | undefined;

  constructor(
    code: PhoenixOrderErrorCode,
    options: { message?: string; onboarding?: string; cause?: unknown } = {},
  ) {
    super(options.message ?? PHOENIX_ORDER_ERROR_MESSAGES[code]);
    this.name = "PhoenixOrderError";
    this.code = code;
    this.onboarding = options.onboarding;
    if (options.cause !== undefined) {
      Object.defineProperty(this, "cause", { value: options.cause, enumerable: false, configurable: true });
    }
  }
}

const invalid = (message: string) => new PhoenixOrderError("invalid-input", { message });

export const PHOENIX_ONBOARDING =
  "This wallet has no active Phoenix trader account. Activate it once on phoenix.trade (no referral " +
  "code needed), or through POST /v1/exchange/build-register-ixs then /v1/exchange/send-register-ixs, " +
  "deposit USDC, then build the order again.";

export type OrderSide = "long" | "short";

export interface FlightBuilder {
  /** Builder authority registered with Flight (public key). */
  authority: string;
  /**
   * Approved builder fee in bps (integer 0–10000). It is encoded into the Flight instruction as a fee
   * override, so the fee shown is the fee charged; the built instruction is decoded and checked.
   */
  feeBps: number;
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
  /** Route through Flight (beta) at the builder's approved fee. */
  builder?: FlightBuilder;
}

export interface PhoenixOrderOptions {
  apiUrl?: string;
  rpcUrl?: string;
  /** Compute-unit limit for the transaction; defaults to {@link DEFAULT_COMPUTE_UNIT_LIMIT}. */
  computeUnitLimit?: number;
  /** Hard deadline per network call (API or RPC); defaults to the reader's 5000 ms. */
  timeoutMs?: number;
  /** Clock for freshness checks (ms since epoch); defaults to Date.now. */
  now?: () => number;
}

/** Market stats older than this are refused. */
export const MARK_MAX_AGE_MS = 10_000;
/** Market stats stamped further in the future than this are refused (clock skew). */
export const MARK_MAX_FUTURE_SKEW_MS = 2_000;
/** A built ticket is valid for this long; the UI must call {@link assertTicketFresh} before signing. */
export const TICKET_TTL_MS = 30_000;

/** Throws "stale-market-data" unless the mark is at most 10 s old and at most 2 s in the future. */
export function assertMarkFresh(markTimeMs: number, nowMs: number): void {
  if (
    !Number.isFinite(markTimeMs) ||
    nowMs - markTimeMs > MARK_MAX_AGE_MS ||
    markTimeMs - nowMs > MARK_MAX_FUTURE_SKEW_MS
  ) {
    throw new PhoenixOrderError("stale-market-data");
  }
}

/** Throws "ticket-expired" once `nowMs` reaches the ticket's `expiresAt`. Call before asking the wallet to sign. */
export function assertTicketFresh(summary: Pick<MarketOrderSummary, "expiresAt">, nowMs: number): void {
  const expires = Date.parse(summary.expiresAt);
  if (!Number.isFinite(expires) || nowMs >= expires) throw new PhoenixOrderError("ticket-expired");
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
    throw invalid("computeUnitLimit must be an integer in [1, 1400000]");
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
   * Phoenix taker fee rate: the market's base rate. Trader-specific fee multipliers (Phoenix reports
   * some as 0) are ignored, so fees are never understated (constitution III).
   */
  takerFeeRate: number;
  /** Taker fee at mark notional. */
  takerFeeUsd: number;
  /** Builder fee at mark notional; the rate encoded in the Flight instruction. */
  builderFeeUsd: number;
  builderBps: number;
  /** Taker + builder fee at mark notional. */
  estFeeUsd: number;
  /**
   * Taker + builder fee at max(mark, worst price) × size: the worst-price notional for a long; for
   * a short the worst price is below mark, so mark is the larger (still conservative) bound.
   */
  maxFeeUsd: number;
  /** True when routed through Flight (beta). */
  flight: boolean;
  feePayer: string;
  recentBlockhash: string;
  lastValidBlockHeight: string;
  source: "phoenix";
  /** ISO time the transaction was built. */
  builtAt: string;
  /** builtAt + 30 s. Do not ask the wallet to sign after this; see {@link assertTicketFresh}. */
  expiresAt: string;
}

/** Fee estimate and conservative bound for a market order (shared with the margin preview). */
export function orderFees(params: {
  baseUnits: number;
  markPriceUsd: number;
  worstPriceUsd: number;
  takerFeeRate: number;
  builderBps: number;
}): { takerFeeUsd: number; builderFeeUsd: number; estFeeUsd: number; maxFeeUsd: number } {
  const { baseUnits, markPriceUsd, worstPriceUsd: worst, takerFeeRate, builderBps } = params;
  const rate = takerFeeRate + builderBps / 10_000;
  const markNotional = baseUnits * markPriceUsd;
  return {
    takerFeeUsd: markNotional * takerFeeRate,
    builderFeeUsd: (markNotional * builderBps) / 10_000,
    estFeeUsd: markNotional * rate,
    maxFeeUsd: baseUnits * Math.max(markPriceUsd, worst) * rate,
  };
}

export interface UnsignedOrderTx {
  /** Unsigned v0 transaction, wire format, base64. */
  txBase64: string;
  summary: MarketOrderSummary;
}

/** Price limit for a market order: mark moved against the trader by `bps`. */
export function worstPriceUsd(markPriceUsd: number, side: OrderSide, bps: number): number {
  if (!Number.isFinite(markPriceUsd) || markPriceUsd <= 0) {
    throw invalid("mark price must be finite and > 0");
  }
  if (!Number.isFinite(bps) || bps < 1 || bps > 5000) {
    throw invalid("maxSlippageBps must be in [1, 5000]");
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
  if (msg.version === 1) throw invalid("v1 transactions are not supported");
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

const bytesStartWith = (data: ArrayLike<number>, prefix: ArrayLike<number> | undefined): boolean => {
  if (!prefix || data.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (data[i] !== prefix[i]) return false;
  return true;
};

/**
 * What a built order instruction actually routes through: a plain Phoenix instruction, or a Flight
 * proxy with (feeBps) or without (null) a fee override. Anything else is refused.
 */
export function orderRouting(
  ix: Pick<InstructionsWithAccountsAndData, "programAddress" | "data">,
  phoenixProgram: string,
): { flight: false } | { flight: true; feeBps: bigint | null } {
  if (ix.programAddress === phoenixProgram) return { flight: false };
  if (ix.programAddress !== flight.FLIGHT_PROGRAM_ADDRESS) {
    throw new PhoenixOrderError("order-build-failed", { cause: "unexpected program in order instruction" });
  }
  const withFee = flight.FLIGHT_DISCRIMINANTS.PROXY_INSTRUCTION_WITH_FEE_OVERRIDE;
  if (withFee && bytesStartWith(ix.data, withFee)) {
    const { feeBpsOverride } = flight
      .getProxyInstructionWithFeeOverrideParamsDecoder()
      .decode(ix.data, withFee.length);
    return { flight: true, feeBps: feeBpsOverride };
  }
  if (bytesStartWith(ix.data, flight.FLIGHT_DISCRIMINANTS.PROXY_INSTRUCTION))
    return { flight: true, feeBps: null };
  throw new PhoenixOrderError("order-build-failed", { cause: "unknown Flight instruction" });
}

function wrap<T>(
  code: "api-error" | "rpc-error",
  p: Promise<T>,
  label: string,
  timeoutMs: number,
): Promise<T> {
  return withDeadline(p, timeoutMs, label).catch((err: unknown) => {
    if (err instanceof PhoenixOrderError) throw err;
    throw new PhoenixOrderError(code, { cause: err });
  });
}

function parseAuthority(value: string, field: string): Address {
  try {
    return address(value);
  } catch {
    throw invalid(`${field} is not a valid Solana address`);
  }
}

/** Build an unsigned Phoenix market order for `authority`'s default cross-margin account. */
export async function buildMarketOrderTx(
  input: BuildMarketOrderInput,
  options: PhoenixOrderOptions = {},
): Promise<UnsignedOrderTx> {
  const now = options.now ?? Date.now;
  const authority = parseAuthority(input.authority, "authority");
  if (input.side !== "long" && input.side !== "short") throw invalid("side must be 'long' or 'short'");
  // Validates bps before any network call.
  worstPriceUsd(1, input.side, input.maxSlippageBps);
  const builder = input.builder ?? null;
  const builderAuthority = builder ? parseAuthority(builder.authority, "builder.authority") : null;
  if (builder && (!Number.isInteger(builder.feeBps) || builder.feeBps < 0 || builder.feeBps > 10_000)) {
    throw invalid("builder.feeBps must be an integer in [0, 10000]");
  }
  const rpcUrl = options.rpcUrl ?? DEFAULT_SOLANA_RPC_URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cuIx = computeUnitLimitIx(options.computeUnitLimit ?? DEFAULT_COMPUTE_UNIT_LIMIT);

  const client: PhoenixClient = createPhoenixClient({
    apiUrl: options.apiUrl ?? DEFAULT_PHOENIX_API_URL,
    rpcUrl,
    ws: false,
    ...(builder && builderAuthority
      ? {
          flight: {
            builderAuthority: builderAuthority as Authority,
            builderPdaIndex: builder.builderPdaIndex ?? 0,
            builderSubaccountIndex: builder.builderSubaccountIndex ?? 0,
            feeBpsOverride: BigInt(builder.feeBps),
          },
        }
      : {}),
  });
  try {
    await wrap("api-error", client.exchange.ready(), "exchange metadata", timeoutMs);
    const market = client.exchange.market(input.symbol);
    if (!market) throw new PhoenixOrderError("unknown-symbol");
    if (market.marketStatus !== "active") throw new PhoenixOrderError("market-inactive");
    const unitParams = { tickSize: market.tickSize, baseLotsDecimals: market.baseLotsDecimals };

    let baseLots: bigint;
    try {
      baseLots = baseUnitsToBaseLotsWithMarketParams(input.baseUnits, unitParams);
    } catch {
      throw invalid("baseUnits must be a non-negative decimal");
    }
    if (baseLots <= 0n) throw invalid("baseUnits is below one lot");
    const baseUnits = Number(baseLots) / 10 ** market.baseLotsDecimals;

    const [trader, stats] = await Promise.all([
      wrap(
        "api-error",
        client.api.traders().getTraderStateSnapshot(authority, { traderPdaIndex: 0 }),
        "trader state",
        timeoutMs,
      ),
      wrap(
        "api-error",
        client.api.markets().getLatestMarketStats(input.symbol),
        `market stats ${input.symbol}`,
        timeoutMs,
      ),
    ]);
    if (!canPlaceMarketOrder(trader.snapshot)) {
      throw new PhoenixOrderError("account-not-activated", { onboarding: PHOENIX_ONBOARDING });
    }
    let mark: ReturnType<typeof normaliseMarketStats>;
    try {
      mark = normaliseMarketStats(stats, input.symbol);
    } catch (err) {
      throw new PhoenixOrderError("api-error", { cause: err });
    }
    assertMarkFresh(Date.parse(mark.fetchedAt), now());

    if (builderAuthority) {
      const state = await withDeadline(
        flight.fetchBuilderState({
          client: { fetchAccount: (a) => client.rpc.accounts.fetchAccount(a) },
          authority: builderAuthority as Authority,
          phoenixProgramAddress: client.pda.getProgramAddress(),
          skipCache: true,
        }),
        timeoutMs,
        "builder state",
      ).catch((err: unknown) => {
        throw new PhoenixOrderError("builder-unavailable", { cause: err });
      });
      if (!state.isActive)
        throw new PhoenixOrderError("builder-unavailable", { cause: "builder not active" });
    }

    const limitUsd = worstPriceUsd(mark.markPrice, input.side, input.maxSlippageBps);
    let orderPacket: Awaited<ReturnType<PhoenixClient["orderPackets"]["buildMarketOrderPacket"]>>;
    let ix: InstructionsWithAccountsAndData;
    try {
      orderPacket = await client.orderPackets.buildMarketOrderPacket({
        symbol: input.symbol,
        side: input.side === "long" ? Side.Bid : Side.Ask,
        baseUnits: input.baseUnits,
        priceLimitUsd: limitUsd,
      });
      ix = await client.ixs.buildPlaceMarketOrder({
        authority: authority as Authority,
        symbol: input.symbol as PhoenixSymbol,
        orderPacket,
        traderPdaIndex: 0,
        traderSubaccountIndex: 0,
      });
    } catch (err) {
      throw new PhoenixOrderError(builder ? "builder-unavailable" : "order-build-failed", { cause: err });
    }
    if (orderPacket.priceInTicks === null || orderPacket.numBaseLots !== baseLots) {
      throw new PhoenixOrderError("order-build-failed", { cause: "packet does not match the request" });
    }

    // The fee shown must be the fee charged: decode what was built and compare.
    const routing = orderRouting(ix, client.pda.getProgramAddress());
    if (builder) {
      if (!routing.flight || routing.feeBps !== BigInt(builder.feeBps)) {
        throw new PhoenixOrderError("builder-unavailable", { cause: "Flight fee in instruction differs" });
      }
    } else if (routing.flight) {
      throw new PhoenixOrderError("order-build-failed", { cause: "unexpected Flight routing" });
    }
    const builderBps = builder ? builder.feeBps : 0;

    const { value: latest } = await wrap(
      "rpc-error",
      createSolanaRpc(rpcUrl).getLatestBlockhash({ commitment: "confirmed" }).send(),
      "latest blockhash",
      timeoutMs,
    );
    let txBase64: string;
    try {
      txBase64 = assembleUnsignedTx({
        feePayer: authority,
        instructions: [cuIx, ix],
        blockhash: latest.blockhash,
        lastValidBlockHeight: latest.lastValidBlockHeight,
      });
    } catch (err) {
      throw new PhoenixOrderError("order-build-failed", { cause: err });
    }

    const worst = ticksToUsdWithMarketParams(orderPacket.priceInTicks, unitParams);
    const takerFeeRate = market.takerFee;
    const fees = orderFees({
      baseUnits,
      markPriceUsd: mark.markPrice,
      worstPriceUsd: worst,
      takerFeeRate,
      builderBps,
    });
    const builtAtMs = now();
    return {
      txBase64,
      summary: {
        symbol: input.symbol,
        side: input.side,
        baseUnits,
        baseLots: baseLots.toString(),
        markPriceUsd: mark.markPrice,
        markFetchedAt: mark.fetchedAt,
        worstPriceUsd: worst,
        maxSlippageBps: input.maxSlippageBps,
        notionalUsd: baseUnits * mark.markPrice,
        takerFeeRate,
        ...fees,
        builderBps,
        flight: builder !== null,
        feePayer: authority,
        recentBlockhash: latest.blockhash,
        lastValidBlockHeight: latest.lastValidBlockHeight.toString(),
        source: "phoenix",
        builtAt: new Date(builtAtMs).toISOString(),
        expiresAt: new Date(builtAtMs + TICKET_TTL_MS).toISOString(),
      },
    };
  } catch (err) {
    if (err instanceof PhoenixOrderError) throw err;
    throw new PhoenixOrderError("order-build-failed", { cause: err });
  } finally {
    client.dispose();
  }
}
