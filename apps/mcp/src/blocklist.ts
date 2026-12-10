// Block list for the hosted server (spec 029 FR-018): a JSON array of AuthKit user IDs (sub). Re-read
// when its mtime changes, checked at most every 10 s, so a block takes effect without a restart (unlike
// revoking in WorkOS, which leaves already-issued access tokens valid until they expire).
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "./usage-store.js";

export const BLOCKLIST_CHECK_MS = 10_000;

export interface Blocklist {
  isBlocked(sub: string): boolean;
}

/** Parses the file: a JSON array of non-empty strings. Anything else is an error (the caller keeps the old list). */
export function parseBlocklist(text: string): Set<string> {
  if (text.trim() === "") return new Set();
  const raw: unknown = JSON.parse(text);
  if (!Array.isArray(raw)) throw new Error("block list must be a JSON array of user IDs");
  const out = new Set<string>();
  for (const v of raw) {
    if (typeof v !== "string" || v.trim() === "")
      throw new Error("block list entries must be user ID strings");
    out.add(v.trim());
  }
  return out;
}

/** Reads the file; a missing file is an empty list. Throws on an unreadable or malformed file. */
export function readBlocklist(path: string): Set<string> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw err;
  }
  return parseBlocklist(text);
}

/** The file's mtime, or null only when it does not exist. Any other error (EACCES, EIO...) throws. */
function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export interface BlocklistSnapshot {
  subs: Set<string>;
  /** mtime of the file read, or null when it does not exist. */
  mtimeMs: number | null;
}

/**
 * Reads the list and the mtime it was read at (startup). Throws on a malformed or unreadable file (any
 * error but "does not exist"): the server refuses to start rather than run with nobody blocked.
 */
export function loadBlocklist(path: string): BlocklistSnapshot {
  const mtimeMs = mtimeOf(path);
  return { subs: mtimeMs === null ? new Set() : readBlocklist(path), mtimeMs };
}

export async function writeBlocklist(path: string, subs: Iterable<string>): Promise<void> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, `${JSON.stringify([...new Set(subs)].sort(), null, 2)}\n`);
}

export function createBlocklist(
  path: string,
  opts: {
    clock?: () => number;
    onError?: (message: string) => void;
    checkEveryMs?: number;
    /** The list read at startup: a later bad edit keeps it instead of an empty list. */
    initial?: BlocklistSnapshot;
  } = {},
): Blocklist {
  const clock = opts.clock ?? Date.now;
  const every = opts.checkEveryMs ?? BLOCKLIST_CHECK_MS;
  let subs = new Set<string>(opts.initial?.subs ?? []);
  let mtimeMs: number | null = opts.initial === undefined ? null : opts.initial.mtimeMs;
  let checkedAtMs = opts.initial === undefined ? Number.NEGATIVE_INFINITY : clock();

  const refresh = () => {
    try {
      const m = mtimeOf(path);
      if (m === mtimeMs) return;
      if (m === null) {
        // The file vanished after it existed. The admin CLI writes atomically, so this is not a normal
        // edit: keep the last list. To unblock everyone, write an empty list ([]).
        if (subs.size > 0) throw new Error("block list file disappeared; keeping the last list");
        mtimeMs = null;
        return;
      }
      subs = readBlocklist(path);
      mtimeMs = m;
    } catch (err) {
      // Keep the previous list rather than unblocking anyone on a bad edit or a storage error; retried
      // at the next check.
      opts.onError?.(`block list not reloaded: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return {
    isBlocked(sub) {
      const nowMs = clock();
      if (nowMs - checkedAtMs >= every) {
        checkedAtMs = nowMs;
        refresh();
      }
      return subs.has(sub);
    },
  };
}
