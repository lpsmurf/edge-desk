import { describe, expect, it, vi } from "vitest";
import {
  getConfirmedBlockHeight,
  getFinalizedBlockHeight,
  getSignatureStatus,
  isBlockhashValid,
  lookupSignature,
  MAX_LOG_LINES,
  RpcError,
  simulateTransaction,
  trimLogs,
} from "./solana-rpc";

const reply = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

const opts = (f: typeof fetch) => ({ url: "https://rpc.invalid/?api-key=SECRET", timeoutMs: 1000, fetch: f });

describe("simulateTransaction", () => {
  it("sends sigVerify false and keeps the blockhash", async () => {
    const f = reply({ result: { value: { err: null, logs: ["a"], unitsConsumed: 5 } } });
    const r = await simulateTransaction("AQAB", opts(f));
    expect(r).toMatchObject({ ok: true, err: null, unitsConsumed: 5, logs: ["a"] });
    const sent = JSON.parse(String(vi.mocked(f).mock.calls[0]?.[1]?.body));
    expect(sent.params[1]).toMatchObject({
      sigVerify: false,
      replaceRecentBlockhash: false,
      encoding: "base64",
    });
  });
  it("reports an on-chain error", async () => {
    const f = reply({ result: { value: { err: { InstructionError: [1, { Custom: 1 }] }, logs: [] } } });
    expect(await simulateTransaction("AQAB", opts(f))).toMatchObject({ ok: false });
  });
  it("turns RPC errors and timeouts into RpcError without the URL", async () => {
    const e1 = await simulateTransaction("AQAB", opts(reply({ error: { code: -32602 } }))).catch((e) => e);
    expect(e1).toBeInstanceOf(RpcError);
    expect(e1.code).toBe("rpc-error");
    expect(e1.message).not.toContain("SECRET");
    const timeout = vi.fn(async () => {
      throw Object.assign(new Error("t"), { name: "TimeoutError" });
    }) as unknown as typeof fetch;
    const e2 = await simulateTransaction("AQAB", opts(timeout)).catch((e) => e);
    expect(e2.code).toBe("upstream-timeout");
    const e3 = await simulateTransaction("AQAB", opts(reply({}, 500))).catch((e) => e);
    expect(e3.code).toBe("rpc-error");
  });
});

describe("trimLogs", () => {
  it("keeps the last lines and cuts long ones", () => {
    const logs = Array.from({ length: 50 }, (_, i) => `line ${i} ${"x".repeat(i === 49 ? 500 : 0)}`);
    const out = trimLogs(logs);
    expect(out).toHaveLength(MAX_LOG_LINES);
    expect(out[0]).toBe("line 20 ");
    expect(out.at(-1)?.length).toBeLessThanOrEqual(201);
    expect(trimLogs(null)).toEqual([]);
  });
});

describe("getSignatureStatus", () => {
  it("maps statuses", async () => {
    expect(await getSignatureStatus("s", opts(reply({ result: { value: [null] } })))).toBe("pending");
    expect(
      await getSignatureStatus(
        "s",
        opts(reply({ result: { value: [{ err: null, confirmationStatus: "confirmed" }] } })),
      ),
    ).toBe("confirmed");
    expect(
      await getSignatureStatus(
        "s",
        opts(reply({ result: { value: [{ err: { x: 1 }, confirmationStatus: "processed" }] } })),
      ),
    ).toBe("failed");
  });
});

describe("lookupSignature and getFinalizedBlockHeight", () => {
  it("tells not-found apart from found", async () => {
    expect(await lookupSignature("s", opts(reply({ result: { value: [null] } })))).toEqual({
      found: false,
      status: "pending",
    });
    expect(
      await lookupSignature(
        "s",
        opts(reply({ result: { value: [{ err: null, confirmationStatus: null }] } })),
      ),
    ).toEqual({ found: true, status: "finalized" });
    expect(
      await lookupSignature(
        "s",
        opts(reply({ result: { value: [{ err: { x: 1 }, confirmationStatus: null }] } })),
      ),
    ).toEqual({ found: true, status: "failed" });
  });

  it("reads a finalized block height and rejects junk", async () => {
    expect(await getFinalizedBlockHeight(opts(reply({ result: 123 })))).toBe(123);
    await expect(getFinalizedBlockHeight(opts(reply({ result: "x" })))).rejects.toBeInstanceOf(RpcError);
  });

  it("asks for the height at the named commitment", async () => {
    const f = reply({ result: 456 });
    expect(await getConfirmedBlockHeight(opts(f))).toBe(456);
    const sent = JSON.parse(String(vi.mocked(f).mock.calls[0]?.[1]?.body));
    expect(sent).toMatchObject({ method: "getBlockHeight", params: [{ commitment: "confirmed" }] });
    const g = reply({ result: 1 });
    await getFinalizedBlockHeight(opts(g));
    expect(JSON.parse(String(vi.mocked(g).mock.calls[0]?.[1]?.body)).params).toEqual([
      { commitment: "finalized" },
    ]);
  });
});

describe("isBlockhashValid", () => {
  it("checks at confirmed commitment, so a not-yet-finalized blockhash still reads as valid", async () => {
    const f = reply({ result: { value: true } });
    expect(await isBlockhashValid("h", opts(f))).toBe(true);
    const sent = JSON.parse(String(vi.mocked(f).mock.calls[0]?.[1]?.body));
    expect(sent).toMatchObject({ method: "isBlockhashValid", params: ["h", { commitment: "confirmed" }] });
    expect(await isBlockhashValid("h", opts(reply({ result: { value: false } })))).toBe(false);
    await expect(isBlockhashValid("h", opts(reply({ result: {} })))).rejects.toBeInstanceOf(RpcError);
  });
});
