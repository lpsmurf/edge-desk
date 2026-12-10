// Canonical on-disk locations, resolved from this package's location (never from cwd), so the recorder
// CLIs, the MCP server, the `edge` CLI and the web app all read and write the same files.
// src/ (tsx) and dist/ (built) are both one level below the package root: services/recorder/{src,dist}.
import { basename, dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root (three levels above src/ or dist/). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
/** Gitignored data directory at the repo root. */
export const DATA_DIR = resolve(REPO_ROOT, "data");

/** Calibration backtest ledger. CALIBRATION_LEDGER overrides it. */
export const calibrationLedgerPath = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CALIBRATION_LEDGER || resolve(DATA_DIR, "calibration.jsonl");
/** Paper ledger written by `record`. */
export const paperLedgerPath = (): string => resolve(DATA_DIR, "ledger.jsonl");
/** Copy-trader leaderboard output of `leaderboard --out`. */
export const leaderboardPath = (): string => resolve(DATA_DIR, "leaderboard.json");
/** Committed copy of the leaderboard, served when data/leaderboard.json is absent (e.g. on the hosted demo). */
export const leaderboardFixturePath = (): string =>
  resolve(REPO_ROOT, "services/recorder/fixtures/leaderboard/leaderboard.json");
/** Discovered-trader cache of `leaderboard`. */
export const tradersCachePath = (): string => resolve(DATA_DIR, "traders.json");
/** Directory of snapshots saved by `world-snapshot` (raw World MCP output + validated snapshot). */
export const worldSnapshotDir = (): string => resolve(DATA_DIR, "world-mcp");
/** Committed World quote history (spec 015 T001) read by `world-calibration` and `world-mm-sim`. */
export const worldHistoryDir = (): string => resolve(REPO_ROOT, "services/recorder/fixtures/world-history");
/** Committed World vs Polymarket summaries (aggregates only: no Polymarket prices). */
export const crossVenueReportDir = (): string =>
  resolve(REPO_ROOT, "services/recorder/fixtures/crypto-vs-polymarket");

export const CALIBRATE_COMMAND = "pnpm --filter @edge-desk/recorder calibrate";
export const LEADERBOARD_COMMAND = "pnpm --filter @edge-desk/recorder leaderboard";
export const WORLD_SNAPSHOT_COMMAND = "pnpm --filter @edge-desk/recorder world-snapshot --in <file|->";

/** Repo-relative form of a path (e.g. `data/calibration.jsonl`), or its basename if outside the repo. Never absolute. */
export const displayPath = (file: string): string => {
  const rel = relative(REPO_ROOT, file);
  return rel && !rel.startsWith("..") && resolve(rel) !== rel ? rel : basename(file);
};
