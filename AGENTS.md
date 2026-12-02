# AGENTS.md — Edge Desk

Rules for every agent (the agent, Codex, Kimi) working in this repo. The constitution in
`.specify/memory/constitution.md` wins where anything conflicts.

## Before you change code
1. Read `docs/PLAN.md` and the constitution.
2. Work from a spec: `specs/NNN-name/{spec,plan,tasks}.md`. No spec, no code — run the Spec Kit
   flow first (`/speckit-specify`, `/speckit-plan`, `/speckit-tasks`, `/speckit-implement`).
3. One branch per spec, named after it. Never push to `main`; open a PR.

## Layout
- `packages/core` — pure logic, no I/O. Every function unit-tested (vitest).
- `packages/venue-world`, `packages/venue-phoenix` — one venue each; never import each other.
- `packages/ticket` — the only place both venues meet; builds **unsigned** transactions.
- `apps/web` (Next.js + Solflare), `apps/mcp` (MCP server + `edge` CLI), `services/*` (recorder, altFINS export).

## Hard rules
- Never handle, request, log or store a private key or seed phrase. Agents prepare tickets; users sign.
- Never commit secrets. Only `.env.example` with empty values.
- Every displayed number carries source + timestamp; edges are after all fees.
- Changes to tx building, fees or signing need a second review by Codex.
- Commits: plain subject + body, author `lpsmurf <littleplu@gmail.com>`.
- Ported code from earlier repos goes in its own commit and is listed in the README.

## Commands
```bash
pnpm install
pnpm lint && pnpm build && pnpm typecheck && pnpm test   # build first: packages read each other's dist/ types
```
