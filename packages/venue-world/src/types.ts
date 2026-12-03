/** Raw World API shapes (only the fields we read). Source: docs.world.xyz data-model + events/orderbook API pages. */

export interface WorldMarketAccount {
  marketLedger: string;
  yesMint: string;
  noMint: string;
  isInitialized: boolean;
  redemptionStatus?: string | null;
  scalarOutcomePct?: number | null;
}

export interface WorldMarket {
  ticker: string;
  eventTicker: string;
  marketType?: string;
  title?: string;
  subtitle?: string;
  yesSubTitle?: string;
  noSubTitle?: string;
  /** Unix seconds */
  openTime: number;
  closeTime: number;
  expirationTime?: number;
  /** `initialized | active | inactive | determined | finalized` */
  status: string;
  result?: string;
  /** Basis points YES redeems for once finalized: 10000 = YES won, 0 = NO won, between = scalar. */
  yes_redemption_value?: number | string | null;
  yesRedemptionValue?: number | string | null;
  yesBid?: string | null;
  yesAsk?: string | null;
  noBid?: string | null;
  noAsk?: string | null;
  accounts?: Record<string, WorldMarketAccount>;
  /** Up/Down: feed_id_hex, open_price, close_price (u64, 1e-11 USD). Match: team, league. */
  metadata?: Record<string, unknown> | null;
}

export interface WorldEvent {
  ticker: string;
  seriesTicker: string;
  title?: string;
  subtitle?: string;
  /** Unix seconds */
  strikeDate?: number | null;
  markets?: WorldMarket[] | null;
  /** Up/Down: feed_id_hex, strike_period. Match: team_a_code, team_b_code, kickoff_time_ms, ... */
  metadata?: Record<string, unknown> | null;
}

export interface WorldEventsResponse {
  events: WorldEvent[];
  cursor: number | null;
}

export interface WorldPriceSnapshot {
  /** Unix seconds */
  ts: number;
  slotId: number;
  /** Probability in [0, 1]; null when that side has no quote */
  bid?: number | null;
  ask?: number | null;
  bidQty?: number | null;
  askQty?: number | null;
}

export interface WorldOrderbookResponse {
  yesMint: string;
  noMint: string;
  status: string;
  yes: WorldPriceSnapshot | null;
  no: WorldPriceSnapshot | null;
}
