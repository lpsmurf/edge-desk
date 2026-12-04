// Secrets from the macOS Keychain into process.env at startup, so keys never sit in .env, config or
// the repo (constitution: keys live in the Keychain). Only for variables that are not already set.
// The value is never logged or returned; failures are silent (the feature stays in its keyless mode).
import { execFileSync } from "node:child_process";

/** Env variable -> Keychain generic-password service name (stored with `security add-generic-password`). */
export const KEYCHAIN_SECRETS: Readonly<Record<string, string>> = {
  WORLD_API_KEY: "edge-desk-world-api-key",
};

export type KeychainReader = (service: string) => string | undefined;

/** Reads one generic password via /usr/bin/security; undefined when missing, locked or not on macOS. */
export const securityCliReader: KeychainReader = (service) => {
  if (process.platform !== "darwin") return undefined;
  try {
    const out = execFileSync("/usr/bin/security", ["find-generic-password", "-s", service, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
    const v = out.trim();
    return v === "" ? undefined : v;
  } catch {
    return undefined;
  }
};

/**
 * Sets each KEYCHAIN_SECRETS variable that is unset (or empty) from the Keychain. Returns the names it
 * set — never the values — so callers can mention "WORLD_API_KEY from Keychain" without leaking it.
 */
export function loadKeychainSecrets(
  env: NodeJS.ProcessEnv = process.env,
  read: KeychainReader = securityCliReader,
  secrets: Readonly<Record<string, string>> = KEYCHAIN_SECRETS,
): string[] {
  const set: string[] = [];
  for (const [name, service] of Object.entries(secrets)) {
    if (env[name] !== undefined && env[name]?.trim() !== "") continue;
    const v = read(service);
    if (v !== undefined) {
      env[name] = v;
      set.push(name);
    }
  }
  return set;
}
