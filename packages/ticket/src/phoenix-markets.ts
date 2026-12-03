// Pinned Phoenix market metadata (source and date in venue-phoenix markets.ts). The SDK-free
// subpath, so the browser bundle does not pull in the Rise SDK.
export {
  matchesPinnedMarket,
  PHOENIX_MARKETS,
  type PinnedPhoenixMarket,
  pinnedPhoenixMarket,
} from "@edge-desk/venue-phoenix/markets";
