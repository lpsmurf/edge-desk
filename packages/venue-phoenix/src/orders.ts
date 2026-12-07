import {
  type Authority,
  baseUnitsToBaseLotsWithMarketParams,
  buildMarketOrderPacketFromMarketParams,
  createPhoenixClient,
  DISCRIMINANTS,
  flight,
  getPhoenixTraderSubaccountAddress,
  getPlaceMarketOrderEncoder,
  type InstructionsWithAccountsAndData,
  PHOENIX_GLOBAL_CONFIGURATION_ADDRESS,
  PHOENIX_LOG_AUTHORITY_ADDRESS,
  PHOENIX_PROGRAM_ADDRESS,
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
import { assertMarkFresh, PhoenixOrderError, ticketExpiresAtMs } from "./fresh.js";
import { matchesPinnedMarket } from "./markets.js";
import { invalidateSharedClient, sharedPhoenixClient, type TicketReads, ticketReads } from "./session.js";

/**
 * Unsigned Phoenix market orders (spec 003, US2).
 *
 * Builds a v0 transaction with the trader's wallet as fee payer and a recent blockhash, and returns
 * it as base64 for the user's wallet to sign. Nothing here accepts, reads or creates a private key,
 * and nothing signs or sends (constitution I, V).
 */

export const DEFAULT_PHOENIX_API_URL = "https://perp-api.phoenix.trade";
export const DEFAULT_SOLANA_RPC_URL = "https://api.mainnet-beta.solana.com";

export {
  assertMarkFresh,
  assertTicketFresh,
  MARK_MAX_AGE_MS,
  MARK_MAX_FUTURE_SKEW_MS,
  PHOENIX_ORDER_ERROR_MESSAGES,
  PhoenixOrderError,
  type PhoenixOrderErrorCode,
  TICKET_TTL_MS,
} from "./fresh.js";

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

/**
 * A Phoenix market order does not fit Solana's default 200k CU per instruction (the spike hit
 * "exceeded CUs meter"); a one-lot SOL order used ~498k CU on 2 Dec 2026, so the default keeps
 * headroom for orders that walk more of the book.
 */
export const DEFAULT_COMPUTE_UNIT_LIMIT = 800_000;
export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
/** Phoenix perps program on mainnet (from the SDK). Orders must call exactly this program. */
export const PHOENIX_PROGRAM_ID: string = PHOENIX_PROGRAM_ADDRESS;
/** Fixed accounts and discriminator of a Phoenix PlaceMarketOrder instruction (from the SDK). */
export const PHOENIX_LOG_AUTHORITY_ID: string = PHOENIX_LOG_AUTHORITY_ADDRESS;
export const PHOENIX_GLOBAL_CONFIG_ID: string = PHOENIX_GLOBAL_CONFIGURATION_ADDRESS;
export const PLACE_MARKET_ORDER_DISCRIMINATOR: Uint8Array = DISCRIMINANTS.PLACE_MARKET_ORDER as Uint8Array;
export const WITHDRAW_FUNDS_DISCRIMINATOR: Uint8Array = DISCRIMINANTS.WITHDRAW_FUNDS as Uint8Array;

/**
 * PlaceMarketOrder instruction data for a market order, built and encoded by the SDK exactly as
 * {@link buildMarketOrderTx} does (default packet fields). Used to pin the ticket package's
 * SDK-free decoder to the real encoding.
 */
export function placeMarketOrderData(params: {
  side: OrderSide;
  baseUnits: number | string;
  priceLimitUsd: number;
  tickSize: number;
  baseLotsDecimals: number;
}): { data: Uint8Array; priceInTicks: bigint; numBaseLots: bigint } {
  const packet = buildMarketOrderPacketFromMarketParams(
    {
      side: params.side === "long" ? Side.Bid : Side.Ask,
      baseUnits: params.baseUnits,
      priceLimitUsd: params.priceLimitUsd,
    },
    { tickSize: params.tickSize, baseLotsDecimals: params.baseLotsDecimals },
  );
  if (packet.priceInTicks === null) throw invalid("price limit is required");
  return {
    data: new Uint8Array(getPlaceMarketOrderEncoder().encode(packet)),
    priceInTicks: packet.priceInTicks,
    numBaseLots: packet.numBaseLots,
  };
}

/** The trader account (PDA) an order for `authority` writes to: pda index 0, subaccount 0. */
export async function traderAccountFor(
  authority: string,
  programId: string = PHOENIX_PROGRAM_ID,
): Promise<string> {
  return getPhoenixTraderSubaccountAddress({
    authority: address(authority) as Authority,
    traderPdaIndex: 0,
    subaccountIndex: 0,
    phoenixProgramAddress: address(programId) as never,
  });
}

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
  /**
   * Phoenix oracle price from the same stats response as the mark. The ticket checks refuse when
   * mark and oracle disagree by more than 2 % (packages/ticket phoenix-markets.ts).
   */
  oraclePriceUsd: number;
  /** On-chain price limit, snapped to the tick grid inside the slippage bound. */
  worstPriceUsd: number;
  /** The same price limit as encoded in the order packet, in ticks (decimal string). */
  priceInTicks: string;
  /** Market unit params, so a client can turn ticks/lots back into USD/units and check them. */
  tickSize: number;
  baseLotsDecimals: number;
  /** Phoenix market (orderbook) account the order trades on; checked in the tx bytes. */
  marketAccount: string;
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
  /** Trader account (PDA, index 0 / subaccount 0) the order writes to; checked in the tx bytes. */
  traderAccount: string;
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

/** Validated order input, ready for the network. */
export interface PreparedOrder {
  authority: Address;
  builder: FlightBuilder | null;
  builderAuthority: Address | null;
  rpcUrl: string;
  apiUrl: string;
  timeoutMs: number;
  cuIx: InstructionsWithAccountsAndData;
}

/** All input checks that need no network. Throws "invalid-input". */
export function prepareOrder(input: BuildMarketOrderInput, options: PhoenixOrderOptions = {}): PreparedOrder {
  const authority = parseAuthority(input.authority, "authority");
  if (input.side !== "long" && input.side !== "short") throw invalid("side must be 'long' or 'short'");
  worstPriceUsd(1, input.side, input.maxSlippageBps);
  const builder = input.builder ?? null;
  const builderAuthority = builder ? parseAuthority(builder.authority, "builder.authority") : null;
  if (builder && (!Number.isInteger(builder.feeBps) || builder.feeBps < 0 || builder.feeBps > 10_000)) {
    throw invalid("builder.feeBps must be an integer in [0, 10000]");
  }
  return {
    authority,
    builder,
    builderAuthority,
    rpcUrl: options.rpcUrl ?? DEFAULT_SOLANA_RPC_URL,
    apiUrl: options.apiUrl ?? DEFAULT_PHOENIX_API_URL,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    cuIx: computeUnitLimitIx(options.computeUnitLimit ?? DEFAULT_COMPUTE_UNIT_LIMIT),
  };
}

/**
 * The client for an order: the shared read-only client, or a dedicated one carrying the Flight
 * builder config. `release` disposes a dedicated client and does nothing for the shared one.
 */
export function orderClient(order: PreparedOrder): { client: PhoenixClient; release: () => void } {
  if (!order.builder || !order.builderAuthority) {
    return { client: sharedPhoenixClient(order.apiUrl, order.rpcUrl), release: () => undefined };
  }
  const client = createPhoenixClient({
    apiUrl: order.apiUrl,
    rpcUrl: order.rpcUrl,
    ws: false,
    flight: {
      builderAuthority: order.builderAuthority as Authority,
      builderPdaIndex: order.builder.builderPdaIndex ?? 0,
      builderSubaccountIndex: order.builder.builderSubaccountIndex ?? 0,
      feeBpsOverride: BigInt(order.builder.feeBps),
    },
  });
  return { client, release: () => client.dispose() };
}

/** Load exchange metadata; a failure drops the shared client so the next ticket retries cleanly. */
export async function readyExchange(client: PhoenixClient, timeoutMs: number): Promise<void> {
  try {
    await wrap("api-error", client.exchange.ready(), "exchange metadata", timeoutMs);
  } catch (err) {
    invalidateSharedClient(client);
    throw err;
  }
}

/** Build an unsigned Phoenix market order for `authority`'s default cross-margin account. */
export async function buildMarketOrderTx(
  input: BuildMarketOrderInput,
  options: PhoenixOrderOptions = {},
): Promise<UnsignedOrderTx> {
  const order = prepareOrder(input, options);
  const { client, release } = orderClient(order);
  try {
    return await buildOrderWith(input, order, client, ticketReads(client, order.authority), options.now);
  } finally {
    release();
  }
}

/** The network part of {@link buildMarketOrderTx}, on a given client and shared per-ticket reads. */
export async function buildOrderWith(
  input: BuildMarketOrderInput,
  order: PreparedOrder,
  client: PhoenixClient,
  reads: TicketReads,
  nowFn?: () => number,
): Promise<UnsignedOrderTx> {
  const now = nowFn ?? Date.now;
  const { authority, builder, builderAuthority, rpcUrl, timeoutMs, cuIx } = order;
  try {
    await readyExchange(client, timeoutMs);
    const market = client.exchange.market(input.symbol);
    if (!market) throw new PhoenixOrderError("unknown-symbol");
    if (market.marketStatus !== "active") throw new PhoenixOrderError("market-inactive");
    // The checkers use the pinned table, not the summary: refuse when the live market differs.
    if (
      !matchesPinnedMarket(input.symbol, {
        marketAccount: String(market.marketPubkey),
        baseLotsDecimals: market.baseLotsDecimals,
        tickSize: Number(market.tickSize),
      })
    ) {
      throw new PhoenixOrderError("unknown-symbol", {
        message: "This Phoenix market differs from Edge Desk's pinned market metadata.",
      });
    }
    const unitParams = { tickSize: market.tickSize, baseLotsDecimals: market.baseLotsDecimals };

    let baseLots: bigint;
    try {
      baseLots = baseUnitsToBaseLotsWithMarketParams(input.baseUnits, unitParams);
    } catch {
      throw invalid("baseUnits must be a non-negative decimal");
    }
    if (baseLots <= 0n) throw invalid("baseUnits is below one lot");
    const baseUnits = Number(baseLots) / 10 ** market.baseLotsDecimals;

    const [trader, allStats] = await Promise.all([
      wrap("api-error", reads.trader(), "trader state", timeoutMs),
      wrap("api-error", reads.stats(), "market stats", timeoutMs),
    ]);
    const stats = allStats.markets.find((m) => m.symbol === input.symbol);
    if (!stats) throw new PhoenixOrderError("api-error", { cause: `no stats for ${input.symbol}` });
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
    const marketAccount = String(market.marketPubkey);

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
        oraclePriceUsd: mark.indexPrice,
        worstPriceUsd: worst,
        priceInTicks: orderPacket.priceInTicks.toString(),
        tickSize: Number(market.tickSize),
        baseLotsDecimals: market.baseLotsDecimals,
        marketAccount,
        maxSlippageBps: input.maxSlippageBps,
        notionalUsd: baseUnits * mark.markPrice,
        takerFeeRate,
        ...fees,
        builderBps,
        flight: builder !== null,
        feePayer: authority,
        traderAccount: await traderAccountFor(authority, client.pda.getProgramAddress()),
        recentBlockhash: latest.blockhash,
        lastValidBlockHeight: latest.lastValidBlockHeight.toString(),
        source: "phoenix",
        builtAt: new Date(builtAtMs).toISOString(),
        expiresAt: new Date(ticketExpiresAtMs(builtAtMs, Date.parse(mark.fetchedAt))).toISOString(),
      },
    };
  } catch (err) {
    if (err instanceof PhoenixOrderError) throw err;
    throw new PhoenixOrderError("order-build-failed", { cause: err });
  }
}
