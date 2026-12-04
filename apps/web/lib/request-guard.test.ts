import { describe, expect, it } from "vitest";
import { checkHost, checkSameOrigin, isAllowedHost } from "./request-guard";

const h = (o: Record<string, string>) => new Headers(o);

describe("host allowlist", () => {
  it("allows loopback with any port, rejects others", () => {
    for (const ok of ["localhost:3055", "127.0.0.1:3055", "[::1]:3055", "localhost"]) {
      expect(isAllowedHost(ok, {})).toBe(true);
    }
    for (const bad of [
      "attacker.example",
      "attacker.example:3055",
      "localhost.attacker.example",
      "127.0.0.1.evil.test:80",
      "",
      "localhost@evil.test",
    ]) {
      expect(isAllowedHost(bad, {})).toBe(false);
    }
    expect(isAllowedHost(null, {})).toBe(false);
  });
  it("adds EDGE_ALLOWED_HOSTS and Vercel hosts", () => {
    const env = {
      EDGE_ALLOWED_HOSTS: "demo.example.com, Other.test:8080",
      VERCEL_URL: "x-abc.vercel.app",
      VERCEL_PROJECT_PRODUCTION_URL: "edge.vercel.app",
    };
    for (const ok of ["demo.example.com", "other.test:8080", "x-abc.vercel.app", "edge.vercel.app"]) {
      expect(isAllowedHost(ok, env)).toBe(true);
    }
    expect(isAllowedHost("evil.example", env)).toBe(false);
  });
  it("checkHost returns 421", () => {
    expect(checkHost(h({ host: "attacker.example" }), {})?.status).toBe(421);
    expect(checkHost(h({ host: "127.0.0.1:3055" }), {})).toBeNull();
  });
});

describe("same-origin gate", () => {
  const get = (headers: Record<string, string>) => checkSameOrigin("GET", "/api/tx-status", h(headers), {});
  it("rejects cross-site Sec-Fetch-Site and foreign Origin", () => {
    expect(get({ "sec-fetch-site": "cross-site" })?.status).toBe(403);
    expect(get({ "sec-fetch-site": "same-site" })?.status).toBe(403);
    expect(get({ origin: "https://evil.example" })?.status).toBe(403);
    expect(get({ origin: "null" })?.status).toBe(403);
  });
  it("allows same-origin, none, no headers, and allowed Origin", () => {
    expect(get({ "sec-fetch-site": "same-origin" })).toBeNull();
    expect(get({ "sec-fetch-site": "none" })).toBeNull();
    expect(get({})).toBeNull();
    expect(get({ origin: "http://localhost:3055" })).toBeNull();
  });
  it("requires application/json for POST /api/ticket/phoenix", () => {
    const post = (ct?: string) =>
      checkSameOrigin("POST", "/api/ticket/phoenix", h(ct ? { "content-type": ct } : {}), {});
    expect(post("text/plain")?.status).toBe(415);
    expect(post()?.status).toBe(415);
    expect(post("application/json; charset=utf-8")).toBeNull();
    expect(checkSameOrigin("POST", "/api/other", h({}), {})).toBeNull();
  });
});
