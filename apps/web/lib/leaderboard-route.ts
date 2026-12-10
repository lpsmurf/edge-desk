// GET /api/leaderboard: serves the file written by `leaderboard --out`. Never runs the (minutes-long)
// job inside a request.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { displayPath, type LeaderboardFile } from "@edge-desk/recorder";

export const LEADERBOARD_COMMAND = "pnpm --filter @edge-desk/recorder leaderboard";

export type LeaderboardResponse =
  | ({ available: true; source: string } & LeaderboardFile)
  | { available: false; reason: string; command: string };

/**
 * A freshly generated local file (data/, gitignored) wins; otherwise the committed copy, so hosted
 * deploys, where data/ does not exist, still show the leaderboard.
 */
export function pickLeaderboardFile(local: string, committed: string): string {
  return existsSync(local) ? local : committed;
}

export async function handleLeaderboardRequest(
  file: string,
): Promise<{ status: number; body: LeaderboardResponse }> {
  const shown = displayPath(file); // never leak the absolute local path
  const missing = (reason: string) => ({
    status: 404,
    body: { available: false as const, reason, command: LEADERBOARD_COMMAND },
  });
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return missing(`No leaderboard file at ${shown}.`);
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return missing(`Leaderboard file ${shown} is not valid JSON.`);
  }
  const f = parsed as Partial<LeaderboardFile> | null;
  if (!f || typeof f.generatedAt !== "string" || !Array.isArray(f.rows) || !f.parameters) {
    return missing(`Leaderboard file ${shown} has an unexpected shape.`);
  }
  return { status: 200, body: { available: true, source: shown, ...(f as LeaderboardFile) } };
}
