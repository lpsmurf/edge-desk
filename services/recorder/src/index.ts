// Records quotes, fair values and outcomes into the paper ledger.
export const PACKAGE = "@edge-desk/recorder";
export {
  ConfigError,
  MAX_PROTOCOL_FEE,
  MAX_WORLD_PROTOCOL_FEE_PER_CONTRACT,
  protocolFeeFromEnv,
} from "./config.js";
export type { CryptoReport, EdgeResult, VenueScore } from "./crypto-vs-polymarket-lib.js";
export type { LeaderboardFile, Row as LeaderboardRow } from "./leaderboard.js";
export {
  CALIBRATE_COMMAND,
  calibrationLedgerPath,
  crossVenueReportDir,
  DATA_DIR,
  displayPath,
  LEADERBOARD_COMMAND,
  leaderboardFixturePath,
  leaderboardPath,
  paperLedgerPath,
  REPO_ROOT,
  WORLD_SNAPSHOT_COMMAND,
  worldHistoryDir,
  worldSnapshotDir,
} from "./paths.js";
export { formatReport } from "./report.js";
export {
  type Coverage,
  DEFAULT_DEADLINE_MS,
  type Envelope,
  PARAMS,
  runScan,
  ScanDeadlineError,
  type ScanDeps,
  ScanError,
  type ScanOptions,
  type SeriesFailure,
  type SourceError,
  SUPPORTED_SERIES,
} from "./run-scan.js";
export { openLedgerWriter, readLedgerText } from "./store.js";
export {
  buildRows,
  loadMarkets,
  loadPhoenix,
  openBases,
  PHOENIX_FILE,
  type PhoenixFile,
  type WorldMarketFile,
} from "./world-calibration-lib.js";
export { buildMmSimReport, type MmSimReport, type MmSimRun, SIM_LABEL } from "./world-mm-sim.js";
export type { FillRule, SimTotals } from "./world-mm-sim-lib.js";
