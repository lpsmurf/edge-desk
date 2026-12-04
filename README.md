# Edge Desk

An edge desk for Solana perps and prediction markets: it shows whether a trade idea is skill or noise
before you sign it.

- Prices World prediction markets against a fair value built from Phoenix perp prices and sharp
  bookmaker lines, after all fees.
- Turns an idea into a ticket — a World order, a Phoenix hedge, or both — that you approve in Solflare.
- Keeps a public paper ledger of every flagged idea and how it resolved.
- Exposes the same engine to agents through an MCP server and CLI. Agents prepare tickets; they never sign.

Built for the Solana **Perps and Prediction Markets** hackathon (Dec 2026).

> Research software. Not financial advice. Perpetuals and prediction markets can lose your whole stake.

## Status

Day 1 of the build. See [docs/PLAN.md](docs/PLAN.md) for scope, schedule and architecture.

## Use with the MCP client

```bash
pnpm install && pnpm build
your MCP client's add command: node apps/mcp/dist/index.js
```

Tools: `list_ideas`, `explain_idea`, `prepare_ticket`, `ledger_summary`. Without `WORLD_API_KEY` they return
fixture data, clearly labelled and never tradable. No tool signs or submits; agents prepare, you sign.
The server speaks MCP 2026-07-28 over stdio (`serveStdio` from `@modelcontextprotocol/server`) and still serves
2025-era clients that open with `initialize`. Each tool is rate limited in process (default 60 calls per minute,
burst 20; set `EDGE_MCP_RATE_PER_MIN` / `EDGE_MCP_RATE_BURST`).
The same engine runs from the terminal: `node apps/mcp/dist/cli.js ideas --json`. See [skill/SKILL.md](skill/SKILL.md).

## Built during the hackathon

Everything in this repository was written during the hackathon (2–8 Dec 2026), except code ported from
the author's earlier projects, which is marked in the commit that ports it and listed here:

- `packages/core/src/devig.ts` and `kelly.ts`: ported from the author's private `polysharp` repo (Oct–Nov 2026). De-vig is unchanged plus a new `clvPoints`; Kelly was rewritten to be fee-aware with injected parameters.

## License

MIT
