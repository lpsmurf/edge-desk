import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { createHandlers } from "./handlers.js";
import { createServer } from "./server.js";
import {
  HOSTED_DESCRIPTION_SUFFIX,
  hostedPolicy,
  TOOL_POLICY,
  type ToolPolicy,
  toolsFor,
} from "./tool-policy.js";

async function list(policy?: ToolPolicy) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const handlers = createHandlers(async () => {
    throw new Error("no scan");
  });
  await createServer(handlers, undefined, policy).connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  return (await client.listTools()).tools;
}

const HOSTED_ON = [
  "check_world_order",
  "evaluate_world_market",
  "ledger_summary",
  "open_order_in_wallet",
  "prepare_ticket",
  "prepare_world_order",
  "suggest_world_quotes",
  "world_book_exposure",
];

describe("tool policy", () => {
  it("every tool server.ts registers has a policy entry (add one when adding a tool)", async () => {
    const tools = await list();
    for (const t of tools) expect(TOOL_POLICY[t.name], `${t.name} has no TOOL_POLICY entry`).toBeDefined();
    expect(Object.keys(TOOL_POLICY).sort()).toEqual(tools.map((t) => t.name).sort());
  });

  it("hosted table: World live ideas off by default, record_world_fill never", () => {
    expect([...toolsFor("hosted")].sort()).toEqual(HOSTED_ON);
    expect([...toolsFor("hosted", { worldLive: true })].sort()).toEqual(
      [...HOSTED_ON, "explain_idea", "list_ideas"].sort(),
    );
    expect(toolsFor("hosted", { worldLive: true }).has("record_world_fill")).toBe(false);
    const killed = toolsFor("hosted", { disabledTools: new Set(["prepare_ticket", "record_world_fill"]) });
    expect(killed.has("prepare_ticket")).toBe(false);
    expect(toolsFor("local").size).toBe(Object.keys(TOOL_POLICY).length);
  });

  it("stdio tools/list is unchanged; the local policy gives the identical list", async () => {
    const plain = await list();
    const local = await list({ profile: "local", tools: toolsFor("local"), descriptionSuffix: "" });
    expect(local).toEqual(plain);
    for (const t of plain) expect(t.description).not.toContain(HOSTED_DESCRIPTION_SUFFIX);
  });

  it("hosted server registers only its tools, with the shared-server warning; same titles and annotations", async () => {
    const plain = await list();
    const hosted = await list(
      hostedPolicy({ worldLive: false, disabledTools: new Set(), deadlineMs: 20_000 }),
    );
    expect(hosted.map((t) => t.name).sort()).toEqual(HOSTED_ON);
    for (const t of hosted) {
      const same = plain.find((p) => p.name === t.name);
      expect(t.description).toBe(`${same?.description} ${HOSTED_DESCRIPTION_SUFFIX}`);
      expect(t.title).toBe(same?.title);
      expect(t.annotations).toEqual(same?.annotations);
      expect(t.inputSchema).toEqual(same?.inputSchema);
    }
  });
});
