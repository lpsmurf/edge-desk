import { describe, expect, it } from "vitest";
import { clientKey, createRateLimiter } from "./rate-limit";
import { readBodyCapped } from "./read-body";

describe("token bucket", () => {
  it("allows a burst of 10, then refills one token every 6 s", () => {
    let t = 0;
    const limit = createRateLimiter({ capacity: 10, windowMs: 60_000, now: () => t });
    for (let i = 0; i < 10; i++) expect(limit("a").ok).toBe(true);
    const denied = limit("a");
    expect(denied).toEqual({ ok: false, retryAfterSec: 6 });
    expect(limit("b").ok).toBe(true); // per key
    t = 6_000;
    expect(limit("a").ok).toBe(true);
    expect(limit("a").ok).toBe(false);
  });
  it("bounds the number of tracked clients", () => {
    const limit = createRateLimiter({ capacity: 1, windowMs: 60_000, maxKeys: 2, now: () => 0 });
    limit("a");
    limit("b");
    limit("c"); // evicts "a"
    expect(limit("a").ok).toBe(true);
  });
  it("never trusts the client-supplied first X-Forwarded-For entry", () => {
    const spoofed = new Headers({ "x-forwarded-for": "6.6.6.6, 1.2.3.4" });
    // No proxy configured (dev): headers ignored, one shared bucket.
    expect(clientKey(spoofed, {})).toBe("local");
    // One trusted proxy: the entry it appended (last), not the client's first.
    expect(clientKey(spoofed, { TRUSTED_PROXY_HOPS: "1" })).toBe("1.2.3.4");
    expect(clientKey(new Headers(), { TRUSTED_PROXY_HOPS: "1" })).toBe("local");
  });
  it("uses Vercel's own client-IP headers on Vercel", () => {
    const h = new Headers({ "x-forwarded-for": "6.6.6.6", "x-vercel-forwarded-for": "5.6.7.8" });
    expect(clientKey(h, { VERCEL: "1" })).toBe("5.6.7.8");
    expect(clientKey(new Headers({ "x-real-ip": "9.9.9.9" }), { VERCEL: "1" })).toBe("9.9.9.9");
  });
});

describe("readBodyCapped", () => {
  const post = (body: BodyInit, headers: Record<string, string> = {}) =>
    new Request("http://x/", { method: "POST", body, headers, duplex: "half" } as RequestInit);
  it("reads a body under the cap", async () => {
    expect(await readBodyCapped(post('{"a":1}'), 4096)).toBe('{"a":1}');
  });
  it("refuses a declared Content-Length over the cap without reading", async () => {
    expect(await readBodyCapped(post("{}", { "content-length": "999999" }), 4096)).toBeNull();
  });
  it("stops a stream that passes the cap even without a Content-Length", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1024));
        if (pulled > 100) c.close();
      },
    });
    expect(await readBodyCapped(post(stream), 4096)).toBeNull();
    expect(pulled).toBeLessThan(10);
  });
});
