# apps/web

Next.js terminal with the Solflare wallet adapter. Scaffolded in spec `005-web-terminal`.

## Hand-off: Your agent prepares, you approve in Solflare

An agent (MCP tool `open_order_in_wallet`, or `edge open SOL long 0.05 --slippage 30 --note "..."`)
builds a link such as

    http://localhost:3055/?symbol=SOL&side=long&size=0.05&slippage=30&note=hedge+basis

Opening it shows the Phoenix order drawer pre-filled, with the banner "Order prepared by a link
(e.g. from an AI agent) — unverified. Review every field. Nothing is signed until you approve in
Solflare." and the note as plain text (control and format characters are rejected). Invalid
parameters are listed in the banner and the drawer opens with defaults. The params are removed from
the address bar after reading, so a reload does not re-open it. Base URL: `EDGE_DESK_URL`.

Guarantees:
- The link carries only symbol, side, size, slippage and a note (max 140 chars). Never a transaction,
  wallet address, signature or key; any other parameter is ignored.
- Symbol must be a pinned Phoenix market; slippage within the ticket limits.
- Nothing is quoted or approved automatically: you still click Get quote and approve in Solflare.
  The agent side has no signing code at all.
