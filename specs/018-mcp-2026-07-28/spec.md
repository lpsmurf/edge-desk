# Feature Specification: MCP server on protocol 2026-07-28

**Feature Branch**: `018-mcp-2026-07-28` | **Created**: 2026-12-04 | **Status**: Done | **Depends on**: 016

**Input**: "Make sure the MCP server follows the official tutorial and docs" (https://modelcontextprotocol.io/docs/2026-07-28/getting-started/intro).

## Context (verified 2026-12-04)
- The server used `@modelcontextprotocol/sdk` 1.32.2 with `server.connect(new StdioServerTransport())`. The 2026-07-28
  build-server tutorial says that wiring "only serves 2025-era clients"; the official TypeScript package is now
  `@modelcontextprotocol/server` (2.4.0), served with `serveStdio(factory)`, which negotiates the revision
  (`server/discover` for 2026-07-28 clients, `initialize` for legacy ones).
- Sources: [build-server](https://modelcontextprotocol.io/docs/2026-07-28/develop/build-server.md),
  [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools.md),
  [stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio.md),
  [versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning.md),
  [changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog.md),
  [security](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices.md).

## Requirements
- **FR-001**: Serve stdio with `serveStdio` from `@modelcontextprotocol/server` (pinned 2.4.0); a fresh `McpServer` per
  factory call, shared handlers/stores.
- **FR-002**: Every tool has `title` and `annotations` (read-only vs prepares; open-world where it reads Phoenix or
  Polymarket); registration order deterministic. Annotations are hints only: safety does not rely on them
  (no tool signs or submits anything).
- **FR-003**: stdout carries protocol messages only; logs go to stderr; the process exits on stdin EOF; cancellation
  aborts Phoenix reads.
- **FR-004**: Tool invocations are rate-limited (tools spec, Security Considerations): token bucket per tool,
  60/min, burst 20 (`EDGE_MCP_RATE_PER_MIN`, `EDGE_MCP_RATE_BURST`); refusals are `isError: true`.
- **FR-005**: Tool execution failures return `isError: true` with actionable text; unknown tools and malformed requests
  stay protocol errors (SDK).

## Success Criteria
- **SC-001**: MCP Inspector 2.17.0 `tools/list` and `tools/call` succeed with `--protocol-era modern` and `legacy`
  (verified 2026-12-04: 10 tools, identical titles/annotations in both eras).
- **SC-002**: Full gate passes (1039 tests).

## Not done (stated)
- No `outputSchema` / `structuredContent` (every result path would need a conforming schema).
- Cancellation reaches the Phoenix reads only; Polymarket, the `list_ideas` scan and `prepare_ticket` rely on their
  timeouts.
- Pages not yet checked: logging, progress, pagination utilities.
