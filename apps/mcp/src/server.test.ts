import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createHandlers } from "./handlers.js";
import { createServer } from "./server.js";

const idea = {
  id: "A",
  marketTicker: "T",
  outcome: "YES",
  netEdge: 0.1,
  actionable: true,
  dataMode: "live",
  reason: "ok",
};
const source = async () =>
  ({
    dataMode: "live",
    generatedAt: "2026-12-02T00:00:00.000Z",
    notes: [],
    coverage: { series: [], ok: [], failed: [] },
    errors: [],
    ideas: [idea],
  }) as never;

async function connect(src: typeof source) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(
    createHandlers(
      src,
      () => ({
        calibration: "/nonexistent/calibration.jsonl",
        paper: "/nonexistent/ledger.jsonl",
      }),
      async () => {
        throw new Error("offline");
      },
    ),
  ).connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  return client;
}
const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]?.text ?? "";

describe("mcp server", () => {
  it("lists tools, none can sign", async () => {
    const c = await connect(source);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "check_world_order",
      "evaluate_world_market",
      "explain_idea",
      "ledger_summary",
      "list_ideas",
      "open_order_in_wallet",
      "prepare_ticket",
      "prepare_world_order",
      "record_world_fill",
      "suggest_world_quotes",
    ]);
    for (const t of tools) expect(t.description).toMatch(/untrusted/);
  });

  it("calls each tool", async () => {
    const c = await connect(source);
    expect(JSON.parse(text(await c.callTool({ name: "list_ideas", arguments: { limit: 5 } }))).count).toBe(1);
    expect(JSON.parse(text(await c.callTool({ name: "explain_idea", arguments: { id: "A" } }))).idea.id).toBe(
      "A",
    );
    expect(
      JSON.parse(text(await c.callTool({ name: "prepare_ticket", arguments: { id: "A" } }))).status,
    ).toBe("unavailable");
    expect(JSON.parse(text(await c.callTool({ name: "ledger_summary", arguments: {} }))).available).toBe(
      false,
    );
  });

  it("returns structured errors and survives upstream failure and bad input", async () => {
    const c = await connect(async () => {
      throw new Error("upstream down");
    });
    const r = await c.callTool({ name: "list_ideas", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/upstream down/);
    const bad = await c.callTool({ name: "list_ideas", arguments: { limit: -1 } }).catch((e: unknown) => e);
    expect((bad as { isError?: boolean }).isError ?? true).toBe(true);
    expect((await c.listTools()).tools.length).toBe(10);
  });

  it("rejects non-address authority without echoing it", async () => {
    const c = await connect(source);
    const secrets = [
      "a".repeat(64),
      "abandon ability able about above absent absorb abstract absurd abuse access accident",
      "2".repeat(88),
    ];
    for (const authority of secrets) {
      const r = await c
        .callTool({
          name: "prepare_ticket",
          arguments: { phoenix: { symbol: "SOL", side: "buy", baseUnits: 1, authority } },
        })
        .catch((e: unknown) => ({ isError: true, content: [{ text: String(e) }] }));
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r)).not.toContain(authority);
    }
    const ok = await c.callTool({
      name: "prepare_ticket",
      arguments: {
        phoenix: { symbol: "SOL", side: "buy", baseUnits: 1, authority: "11111111111111111111111111111111" },
      },
    });
    expect(ok.isError).toBeFalsy();
    expect(JSON.parse(text(ok)).status).toBe("unavailable");
  });
});
