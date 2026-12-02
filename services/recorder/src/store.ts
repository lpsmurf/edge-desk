// Append-only paper-ledger store. One JSON line per event; existing bytes are never rewritten.
import { appendFile, mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";

export interface LedgerWriter {
  /** Append exactly one newline-terminated JSON line. */
  append(event: object): Promise<void>;
  /** Release the lock. The ledger itself is untouched. */
  close(): Promise<void>;
}

export async function openLedgerWriter(path: string): Promise<LedgerWriter> {
  await mkdir(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  try {
    const handle = await open(lockPath, "wx");
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    } finally {
      await handle.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      let holder = "unknown pid";
      try {
        holder = `pid ${(JSON.parse(await readFile(lockPath, "utf8")) as { pid: number }).pid}`;
      } catch {
        // unreadable lock file: keep the generic holder
      }
      throw new Error(
        `ledger ${path} is locked by ${holder} (lock file ${lockPath}); remove it only if that process is gone`,
      );
    }
    throw err;
  }
  let closed = false;
  return {
    async append(event) {
      if (closed) throw new Error("ledger writer is closed");
      await appendFile(path, `${JSON.stringify(event)}\n`, { flag: "a" });
    },
    async close() {
      if (closed) return;
      closed = true;
      await rm(lockPath, { force: true });
    },
  };
}

/** Raw ledger text, or "" when the file does not exist yet. Parsing is core's parseLedger. */
export async function readLedgerText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}
