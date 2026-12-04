// Optional local settings: the repo-root `.env` (gitignored; see .env.example). Loaded with Node's
// built-in process.loadEnvFile, so no dependency. Variables already set in the environment (for example
// by an MCP client's config) win over the file. Holds settings only, never keys: secrets stay in the
// macOS Keychain or the host environment (constitution).
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Repo root as seen from this file (src/ or dist/ under apps/mcp). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Loads `<dir>/.env` when it exists. Returns the path loaded, or null. Never throws on a missing file. */
export function loadLocalEnv(dir: string = REPO_ROOT): string | null {
  const path = resolve(dir, ".env");
  if (!existsSync(path)) return null;
  process.loadEnvFile(path);
  return path;
}
