import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { parseCliArgs } from "./cli-args.js";
import { edgeDeskUrl, HANDOFF_NOTE, openOrderInWallet } from "./handoff.js";
import { createServer } from "./server.js";

describe("openOrderInWallet", () => {
  it("builds a link and maps buy/sell", () => {
    const r = openOrderInWallet(
      { symbol: "SOL", side: "sell", baseUnits: 0.1, maxSlippageBps: 20 },
      "http://h:1",
    );
    expect(r.url).toBe("http://h:1/?symbol=SOL&side=short&size=0.1&slippage=20");
    expect(r.note).toBe(HANDOFF_NOTE);
    expect(r.summary).toMatch(/short 0.1 SOL/);
  });
  it("rejects invalid input", () => {
    expect(() => openOrderInWallet({ symbol: "XRP", side: "buy", baseUnits: 1 })).toThrow(/symbol/);
    expect(() =>
      openOrderInWallet({ symbol: "SOL", side: "buy", baseUnits: 1, maxSlippageBps: 500 }),
    ).toThrow(/slippage/);
  });
  it("reads base URL from env", () => {
    expect(edgeDeskUrl({})).toBe("http://localhost:3055");
    expect(edgeDeskUrl({ EDGE_DESK_URL: "https://x.test" })).toBe("https://x.test");
  });
  it("accepts only http(s) EDGE_DESK_URL", () => {
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "ftp://x.test", "not a url"]) {
      expect(() => edgeDeskUrl({ EDGE_DESK_URL: bad })).toThrow(/http/);
    }
  });
  it("is an MCP tool that returns the link", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    const c = new Client({ name: "t", version: "0" });
    await c.connect(b);
    const r = (await c.callTool({
      name: "open_order_in_wallet",
      arguments: { symbol: "BTC", side: "buy", baseUnits: 0.001, maxSlippageBps: 10, note: "hi" },
    })) as { content: { text: string }[] };
    const out = JSON.parse(r.content[0]?.text ?? "{}");
    expect(out.url).toContain("symbol=BTC&side=long&size=0.001&slippage=10&note=hi");
    expect(out.note).toBe(HANDOFF_NOTE);
    const bad = (await c.callTool({
      name: "open_order_in_wallet",
      arguments: { symbol: "NOPE", side: "buy", baseUnits: 1 },
    })) as { isError?: boolean };
    expect(bad.isError).toBe(true);
  });
});

describe("parseCliArgs open", () => {
  it("parses positionals and flags", () => {
    const a = parseCliArgs(["open", "SOL", "long", "0.5", "--slippage", "25", "--note", "n", "--print"]);
    expect(a.positionals).toEqual(["open", "SOL", "long", "0.5"]);
    expect(a.values.slippage).toBe("25");
    expect(a.values.note).toBe("n");
    expect(a.values.print).toBe(true);
  });
});
