// Records quotes, fair values and outcomes into the paper ledger.
export const PACKAGE = "@edge-desk/recorder";
export {
  ConfigError,
  MAX_PROTOCOL_FEE,
  MAX_WORLD_PROTOCOL_FEE_PER_CONTRACT,
  protocolFeeFromEnv,
} from "./config.js";
export type { LeaderboardFile, Row as LeaderboardRow } from "./leaderboard.js";
export {
  CALIBRATE_COMMAND,
  calibrationLedgerPath,
  DATA_DIR,
  displayPath,
  LEADERBOARD_COMMAND,
  leaderboardPath,
  paperLedgerPath,
  REPO_ROOT,
  WORLD_SNAPSHOT_COMMAND,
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
