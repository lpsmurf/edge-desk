# Feature Specification: MCP server and `edge` CLI

**Feature Branch**: `006-mcp-cli` (stacked on `001-world-fair-value`) | **Created**: 2026-12-02 | **Status**: Draft | **Issue**: lpsmurf/edge-desk#4

## User Scenarios & Testing *(mandatory)*

### User Story 1 - An agent asks for mispriced markets (Priority: P1)
In the MCP client (or any MCP client), a user asks "what's mispriced on World right now?". The agent calls `list_ideas` and gets ranked ideas with net edge, reasons and data ages, and can call `explain_idea` for the inputs and fee breakdown.

**Independent Test**: Start the MCP server over stdio, call `list_ideas` in fixture mode, and receive schema-valid ideas with `dataMode: "fixture"`.

### User Story 2 - An agent prepares, never signs (Priority: P1)
The agent calls `prepare_ticket` for an actionable idea, a Phoenix hedge, or a copy trade and gets an unsigned transaction plus a human summary and a link to open it in the web terminal for signing. There is no tool that signs or submits.

### User Story 3 - Same engine from the terminal (Priority: P2)
`edge ideas`, `edge explain <id>`, `edge ticket <id>`, `edge leaderboard`, `edge calibration` print the same data as the MCP tools, with `--json`.

### User Story 4 - Skill package (Priority: P2)
`skill/SKILL.md` lets the MCP client / Solana Agent Kit users install the tools, with safety notes (no keys, prepare-only).

### Edge Cases
- No World key: tools return fixture data clearly labelled; `prepare_ticket` refuses for fixture ideas.
- Upstream errors: tools return structured errors, never crash the server.
- Prompt-injection in market titles: market text is returned as data in a `title` field; tool descriptions tell the agent it is untrusted.

## Requirements *(mandatory)*
- **FR-001**: MCP server (official TypeScript SDK, stdio transport) in `apps/mcp`; tools: `list_ideas`, `explain_idea`, `prepare_ticket`, `ledger_summary`, `leaderboard` (when 008 lands).
- **FR-002**: Tool inputs validated with zod; outputs JSON matching the Idea schema.
- **FR-003**: No tool accepts, stores or requests a private key or seed phrase; no signing or submission tool exists (constitution I, V).
- **FR-004**: CLI `edge` shares the same handlers.
- **FR-005**: Each tool result includes `dataMode` and `generatedAt`.

## Success Criteria *(mandatory)*
- **SC-001**: `your MCP client's add command: node apps/mcp/dist/index.js` works and the tools list in the MCP client.
- **SC-002**: Handler unit tests cover every tool incl. error paths; an in-process MCP client test calls each tool.

## Assumptions
- `@modelcontextprotocol/sdk` current version; ticket preparation delegates to spec 003's order builder once merged (stub interface until then).
