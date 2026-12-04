#!/usr/bin/env node
// Runs a command with the repo-root .env loaded and unset secrets filled from the macOS Keychain, so keys never sit in .env,
// config or the repo (constitution). Same mapping as apps/mcp/src/keychain-env.ts.
// Usage: node scripts/with-keychain.mjs <command> [args...]   e.g. next start -H 127.0.0.1 -p 3055
// The value is never printed. Not on macOS, or no Keychain entry: the command runs without it.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Local settings first: the repo-root .env (gitignored), as the MCP server and CLI load it. The
// environment wins over the file; an unreadable file is reported on stderr and skipped.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(resolve(ROOT, "pnpm-workspace.yaml"))) {
  try {
    process.loadEnvFile(resolve(ROOT, ".env"));
  } catch (err) {
    if (err?.code !== "ENOENT")
      process.stderr.write(`with-keychain: ignoring ${ROOT}/.env (${err?.code ?? "error"})\n`);
  }
}

const KEYCHAIN_SECRETS = { WORLD_API_KEY: "edge-desk-world-api-key" };

function read(service) {
  if (process.platform !== "darwin") return undefined;
  try {
    const v = execFileSync("/usr/bin/security", ["find-generic-password", "-s", service, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    return v === "" ? undefined : v;
  } catch {
    return undefined;
  }
}

const env = { ...process.env };
for (const [name, service] of Object.entries(KEYCHAIN_SECRETS)) {
  if (env[name] !== undefined && env[name].trim() !== "") continue;
  const v = read(service);
  if (v !== undefined) env[name] = v;
}

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  process.stderr.write("usage: with-keychain.mjs <command> [args...]\n");
  process.exit(2);
}
const child = spawn(cmd, args, { stdio: "inherit", env });
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
child.on("exit", (code, signal) => (signal ? process.kill(process.pid, signal) : process.exit(code ?? 1)));
child.on("error", (err) => {
  process.stderr.write(`with-keychain: ${err.message}\n`);
  process.exit(127);
});
