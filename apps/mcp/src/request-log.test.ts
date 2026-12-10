import { describe, expect, it } from "vitest";
import { createRequestLogger } from "./request-log.js";

describe("request log", () => {
  it("writes fixed fields only; the IP appears only as a daily HMAC tag", () => {
    const lines: string[] = [];
    const clock = { now: Date.parse("2026-12-10T12:00:00Z") };
    const log = createRequestLogger(
      (l) => lines.push(l),
      () => clock.now,
    );
    log.request({
      method: "POST",
      path: "/mcp?token=secret-token-value",
      status: 200,
      durationMs: 12.4,
      tools: ["evaluate_world_market", "Robert'); DROP TABLE"],
      ip: "203.0.113.7",
    });
    log.request({ method: "POST", path: "/mcp", status: 200, durationMs: 1, ip: "203.0.113.7" });
    clock.now += 86_400_000;
    log.request({ method: "POST", path: "/mcp", status: 200, durationMs: 1, ip: "203.0.113.7" });
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(Object.keys(parsed[0] ?? {}).sort()).toEqual([
      "client",
      "method",
      "ms",
      "path",
      "status",
      "time",
      "tools",
    ]);
    expect(parsed[0]?.path).toBe("/mcp");
    expect(parsed[0]?.tools).toEqual(["evaluate_world_market"]);
    expect(parsed[0]?.ms).toBe(12);
    expect(parsed[0]?.client).toMatch(/^[0-9a-f]{12}$/);
    // Same IP, same day: same tag. Next day: a fresh key, so tags cannot be joined across days.
    expect(parsed[1]?.client).toBe(parsed[0]?.client);
    expect(parsed[2]?.client).not.toBe(parsed[0]?.client);
    const all = lines.join("\n");
    expect(all).not.toContain("203.0.113.7");
    expect(all).not.toContain("secret-token-value");
    expect(all).not.toContain("DROP");
  });

  it("unknown paths and odd methods are not echoed", () => {
    const lines: string[] = [];
    const log = createRequestLogger((l) => lines.push(l));
    log.request({
      method: "get /x",
      path: "/wallet/9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      status: 404,
      durationMs: 0,
    });
    expect(lines[0]).not.toContain("9xQe");
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ method: "OTHER", path: "other" });
  });

  it("errors log a fixed category only", () => {
    const lines: string[] = [];
    createRequestLogger((l) => lines.push(l)).error("mcp-handler-error");
    expect(Object.keys(JSON.parse(lines[0] ?? "{}"))).toEqual(["time", "error"]);
    expect(JSON.parse(lines[0] ?? "{}").error).toBe("mcp-handler-error");
  });
});
