// Optional local settings: the repo-root `.env` (gitignored; see .env.example). Loaded with Node's
// built-in process.loadEnvFile, so no dependency. Variables already set in the environment (for example
// by an MCP client's config) win over the file. Holds settings only, never keys: secrets stay in the
// macOS Keychain or the host environment (constitution).
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadKeychainSecrets } from "./keychain-env.js";

/** Repo root as seen from this file (src/ or dist/ under apps/mcp). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Only a real Edge Desk checkout qualifies: installed elsewhere (e.g. under node_modules), nothing is loaded. */
function isRepoRoot(dir: string): boolean {
  return existsSync(resolve(dir, "pnpm-workspace.yaml")) && existsSync(resolve(dir, "apps/mcp/package.json"));
}

export type LoadLocalEnvResult =
  | { loaded: true; path: string }
  | { loaded: false; reason: "not-a-checkout" | "no-file" }
  | { loaded: false; reason: "unreadable"; path: string; error: string };

/**
 * Loads `<dir>/.env` when `dir` is an Edge Desk checkout and the file exists. Never throws: a missing
 * file is normal, and an unreadable one is reported (the caller logs it to stderr) and skipped, so
 * settings it held stay unset — for the World fee that means "unverified", the safe default.
 */
export function loadLocalEnv(dir: string = REPO_ROOT): LoadLocalEnvResult {
  if (!isRepoRoot(dir)) return { loaded: false, reason: "not-a-checkout" };
  const path = resolve(dir, ".env");
  try {
    process.loadEnvFile(path);
    return { loaded: true, path };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { loaded: false, reason: "no-file" };
    return { loaded: false, reason: "unreadable", path, error: code ?? "error" };
  }
}

/**
 * Startup helper for the server and CLI: loads the local .env (an unreadable file is reported on
 * stderr only), then fills unset secrets such as WORLD_API_KEY from the macOS Keychain.
 */
export function loadLocalEnvAtStartup(dir?: string): LoadLocalEnvResult {
  const r = loadLocalEnv(dir);
  if (!r.loaded && r.reason === "unreadable") {
    process.stderr.write(`edge-desk: ignoring ${r.path} (${r.error}); settings from it are not applied\n`);
  }
  loadKeychainSecrets();
  return r;
}
