import type { DataMode, Idea } from "@edge-desk/core";

/** JSON envelope returned by /api/ideas (same shape as `scan --json`). */
export interface IdeasResponse {
  dataMode: DataMode;
  generatedAt: string;
  notes: string[];
  ideas: Idea[];
}

/** One calibration bucket: how often outcomes predicted in [lo, hi) actually happened. */
export interface CalibrationBucket {
  lo: number;
  hi: number;
  predicted: number;
  realized: number;
  count: number;
}

export type CalibrationResponse =
  | { available: true; buckets: CalibrationBucket[]; source: string }
  | { available: false; reason: string };
