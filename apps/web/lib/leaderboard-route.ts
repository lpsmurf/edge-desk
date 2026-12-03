// GET /api/leaderboard: serves the file written by `leaderboard --out`. Never runs the (minutes-long)
// job inside a request.
import { readFile } from "node:fs/promises";
import type { LeaderboardFile } from "@edge-desk/recorder";

export const LEADERBOARD_COMMAND = "pnpm --filter @edge-desk/recorder leaderboard";

export type LeaderboardResponse =
  | ({ available: true; source: string } & LeaderboardFile)
  | { available: false; reason: string; command: string };

export async function handleLeaderboardRequest(
  file: string,
): Promise<{ status: number; body: LeaderboardResponse }> {
  const missing = (reason: string) => ({
    status: 404,
    body: { available: false as const, reason, command: LEADERBOARD_COMMAND },
  });
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return missing(`No leaderboard file at ${file}.`);
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return missing(`Leaderboard file ${file} is not valid JSON.`);
  }
  const f = parsed as Partial<LeaderboardFile> | null;
  if (!f || typeof f.generatedAt !== "string" || !Array.isArray(f.rows) || !f.parameters) {
    return missing(`Leaderboard file ${file} has an unexpected shape.`);
  }
  return { status: 200, body: { available: true, source: file, ...(f as LeaderboardFile) } };
}
