import { describe, expect, it } from "vitest";
import { readBodyCapped, readTicketBody } from "./read-body";

const req = (body: ReadableStream<Uint8Array> | string, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/ticket/phoenix", {
    method: "POST",
    body,
    headers,
    // Node needs this for a stream body.
    duplex: "half",
  } as RequestInit);

/** A stream that sends one chunk, then errors (an aborted upload). */
function erroring(): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  let cancelled = false;
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new TextEncoder().encode('{"a":'));
      } else {
        controller.error(new Error("aborted"));
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, cancelled: () => cancelled };
}

describe("readTicketBody", () => {
  it("returns the text of a normal body", async () => {
    expect(await readTicketBody(req('{"ok":1}'), 4096)).toEqual({ ok: true, raw: '{"ok":1}' });
  });

  it("refuses an oversized body with 413", async () => {
    const r = await readTicketBody(req("x".repeat(5000)), 4096);
    expect(r).toMatchObject({ ok: false, status: 413, body: { code: "invalid-input" } });
  });

  it("turns an errored stream into a sanitized 400 aborted-body instead of rejecting", async () => {
    const { stream } = erroring();
    const r = await readTicketBody(req(stream), 4096);
    expect(r).toEqual({
      ok: false,
      status: 400,
      body: { code: "aborted-body", message: "The request body could not be read." },
    });
    expect(JSON.stringify(r)).not.toContain('aborted"');
  });

  it("readBodyCapped rejects on an errored stream and releases the reader", async () => {
    const { stream } = erroring();
    const request = req(stream);
    await expect(readBodyCapped(request, 4096)).rejects.toThrow();
    // The lock is released: the body stream is no longer locked by our reader.
    expect(request.body?.locked).toBe(false);
  });
});
