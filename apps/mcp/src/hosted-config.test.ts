import { describe, expect, it } from "vitest";
import { DEFAULT_HOSTED_LIMITS, flag, loadHostedConfig, originHostname } from "./hosted-config.js";

const BASE = {
  EDGE_MCP_PUBLIC_HOST: "mcp.example.test",
  EDGE_AUTHKIT_ISSUER: "https://auth.example.test",
  EDGE_MCP_TRUST_CF: "1",
  EDGE_DESK_URL: "https://edgedesk.example.test",
};

describe("hosted config", () => {
  it("defaults: hosted profile, Polymarket and World live off, spec limits, repo data paths", () => {
    const r = loadHostedConfig(BASE, "/repo");
    if (!r.ok) throw new Error(r.errors.join("; "));
    const c = r.config;
    expect(c.profile).toBe("hosted");
    expect(c.polymarketEnabled).toBe(false);
    expect(c.worldLive).toBe(false);
    expect(c.trustCloudflare).toBe(true);
    expect(c.webUrl).toBe("https://edgedesk.example.test");
    expect(c.bindHost).toBe("127.0.0.1");
    expect(c.port).toBe(8787);
    expect(c.resourceUrl.href).toBe("https://mcp.example.test/mcp");
    expect(c.allowedOrigins).toEqual([]);
    expect(c.limits).toEqual(DEFAULT_HOSTED_LIMITS);
    expect(c.limits.maxBodyBytes).toBe(512 * 1024);
    expect(c.limits.dailyCap).toBe(500);
    expect(c.usageDir).toBe("/repo/data/hosted-usage");
    expect(c.blocklistFile).toBe("/repo/data/hosted-blocklist.json");
    expect(c.usageRetentionDays).toBe(90);
    expect(Object.isFrozen(c)).toBe(true);
  });

  it("switches and lists", () => {
    const r = loadHostedConfig(
      {
        ...BASE,
        EDGE_POLYMARKET_ENABLED: "1",
        EDGE_HOSTED_WORLD_LIVE: "true",
        WORLD_API_KEY: "test-key-not-real",
        EDGE_MCP_TRUST_CF: "1",
        EDGE_MCP_DISABLED_TOOLS: "prepare_ticket, ledger_summary,",
        EDGE_MCP_ALLOWED_ORIGINS: "https://edgedesk.hfsp.cloud,app.example.test",
        EDGE_MCP_RESOURCE_URL: "https://mcp.example.test/mcp",
      },
      "/repo",
    );
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.config.polymarketEnabled).toBe(true);
    expect(r.config.worldLive).toBe(true);
    expect(r.config.trustCloudflare).toBe(true);
    expect([...r.config.disabledTools]).toEqual(["prepare_ticket", "ledger_summary"]);
    expect(r.config.allowedOrigins).toEqual(["edgedesk.hfsp.cloud", "app.example.test"]);
  });

  it("the HTTP server is hosted only: any other EDGE_MCP_PROFILE refuses to start", () => {
    for (const p of ["local", "Hosted", "dev"]) {
      const r = loadHostedConfig({ ...BASE, EDGE_MCP_PROFILE: p }, "/repo");
      expect(r.ok === false && r.errors.join(" ")).toMatch(/EDGE_MCP_PROFILE must be "hosted"/);
    }
    const ok = loadHostedConfig({ ...BASE, EDGE_MCP_PROFILE: "hosted" }, "/repo");
    expect(ok.ok && ok.config.profile).toBe("hosted");
  });

  it("needs Cloudflare in front unless direct access is explicitly allowed", () => {
    const direct = loadHostedConfig({ ...BASE, EDGE_MCP_TRUST_CF: "" }, "/repo");
    expect(direct.ok === false && direct.errors.join(" ")).toMatch(/EDGE_MCP_TRUST_CF must be 1/);
    const allowed = loadHostedConfig(
      { ...BASE, EDGE_MCP_TRUST_CF: "0", EDGE_MCP_ALLOW_DIRECT: "1" },
      "/repo",
    );
    expect(allowed.ok && allowed.config.trustCloudflare).toBe(false);
  });

  it("requires EDGE_DESK_URL over https", () => {
    for (const v of [undefined, "", "http://edgedesk.example.test", "not a url"]) {
      const r = loadHostedConfig({ ...BASE, EDGE_DESK_URL: v }, "/repo");
      expect(r.ok === false && r.errors.join(" ")).toMatch(/EDGE_DESK_URL/);
    }
  });

  it("rejects unknown tool names in the kill switch", () => {
    const r = loadHostedConfig({ ...BASE, EDGE_MCP_DISABLED_TOOLS: "prepare_ticket,prepare_tiket" }, "/repo");
    expect(r.ok === false && r.errors.join(" ")).toMatch(/unknown tool "prepare_tiket"/);
  });

  it("invalid numbers fall back to defaults", () => {
    const r = loadHostedConfig(
      {
        ...BASE,
        EDGE_MCP_USER_PER_MIN: "-3",
        EDGE_MCP_USER_DAILY_CAP: "abc",
        EDGE_MCP_PORT: "",
        EDGE_MCP_USER_BURST: "7",
      },
      "/repo",
    );
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.config.limits.userPerMinute).toBe(30);
    expect(r.config.limits.dailyCap).toBe(500);
    expect(r.config.limits.userBurst).toBe(7);
    expect(r.config.port).toBe(8787);
  });

  it("refuses missing or unsafe required values", () => {
    const r = loadHostedConfig(
      { EDGE_AUTHKIT_ISSUER: "http://auth.example.test", EDGE_MCP_ALLOWED_ORIGINS: "http://" },
      "/repo",
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/EDGE_MCP_PUBLIC_HOST/);
    expect(r.errors.join(" ")).toMatch(/EDGE_MCP_RESOURCE_URL/);
    expect(r.errors.join(" ")).toMatch(/EDGE_AUTHKIT_ISSUER/);
    expect(r.errors.join(" ")).toMatch(/EDGE_MCP_ALLOWED_ORIGINS/);
    const q = loadHostedConfig({ ...BASE, EDGE_MCP_RESOURCE_URL: "https://mcp.example.test/mcp?x=1" }, "/r");
    expect(q.ok).toBe(false);
    const port = loadHostedConfig({ ...BASE, EDGE_MCP_PORT: "70000" }, "/r");
    expect(port.ok).toBe(false);
  });

  it("World live refuses to start without a key; World caps are configurable", () => {
    const noKey = loadHostedConfig({ ...BASE, EDGE_HOSTED_WORLD_LIVE: "1" }, "/r");
    expect(noKey.ok).toBe(false);
    if (!noKey.ok) expect(noKey.errors.join(" ")).toMatch(/needs WORLD_API_KEY/);
    const off = loadHostedConfig({ ...BASE }, "/r");
    expect(off.ok).toBe(true);
    if (off.ok) {
      expect(off.config.limits.worldUserDailyCap).toBe(20);
      expect(off.config.limits.worldScansPerDay).toBe(500);
      expect(off.config.limits.worldScanTtlMs).toBe(60_000);
    }
    const set = loadHostedConfig(
      {
        ...BASE,
        EDGE_HOSTED_WORLD_LIVE: "1",
        WORLD_API_KEY: "test-key-not-real",
        EDGE_MCP_USER_WORLD_DAILY_CAP: "5",
        EDGE_HOSTED_WORLD_SCANS_PER_DAY: "100",
        EDGE_HOSTED_WORLD_SCAN_TTL_SEC: "120",
      },
      "/r",
    );
    expect(set.ok).toBe(true);
    if (set.ok) {
      expect(set.config.worldLive).toBe(true);
      expect(set.config.limits.worldUserDailyCap).toBe(5);
      expect(set.config.limits.worldScansPerDay).toBe(100);
      expect(set.config.limits.worldScanTtlMs).toBe(120_000);
    }
  });

  it("flag and originHostname helpers", () => {
    expect(flag("on", false)).toBe(true);
    expect(flag("0", true)).toBe(false);
    expect(flag("maybe", true)).toBe(true);
    expect(originHostname("https://a.example:8443")).toBe("a.example");
    expect(originHostname("b.example")).toBe("b.example");
    expect(originHostname("http://")).toBeNull();
  });
});
