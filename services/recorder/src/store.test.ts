import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openLedgerWriter, readLedgerText } from "./store.js";

const tmp = () => mkdtemp(join(tmpdir(), "ledger-"));
const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

describe("ledger store", () => {
  it("creates parent dirs and appends one line per event", async () => {
    const path = join(await tmp(), "a", "b", "ledger.jsonl");
    const w = await openLedgerWriter(path);
    await w.append({ n: 1 });
    await w.append({ n: 2 });
    await w.close();
    expect(await readFile(path, "utf8")).toBe('{"n":1}\n{"n":2}\n');
  });

  it("preserves existing bytes exactly, including a corrupt last line", async () => {
    const path = join(await tmp(), "ledger.jsonl");
    const before = '{"ok":1}\n{"broken":';
    await writeFile(path, before);
    const w = await openLedgerWriter(path);
    await w.append({ n: 1 });
    await w.close();
    const after = await readFile(path, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(after).toBe(`${before}{"n":1}\n`);
  });

  it("rejects a second writer naming the pid, and close releases the lock", async () => {
    const path = join(await tmp(), "ledger.jsonl");
    const w = await openLedgerWriter(path);
    await expect(openLedgerWriter(path)).rejects.toThrow(new RegExp(`pid ${process.pid}`));
    await w.close();
    expect(await exists(`${path}.lock`)).toBe(false);
    const w2 = await openLedgerWriter(path);
    await w2.close();
  });

  it("readLedgerText returns empty for a missing file", async () => {
    expect(await readLedgerText(join(await tmp(), "nope.jsonl"))).toBe("");
  });
});
