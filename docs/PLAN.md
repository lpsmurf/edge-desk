# Edge Desk — build plan

This is the build plan written on 2 Dec. What shipped is in the README; the name Edge Desk is final.

**Hackathon:** Solana "Perps and Prediction Markets". Submissions close **Tue 8 Dec 2026, 16:00 ET (22:00 CET)**.
**Judges:** World (world.xyz prediction markets), Phoenix (perps), Solflare (wallet).
**Pitch:** an edge desk for Solana perps and prediction markets that shows whether a trade idea is skill or noise before you sign it.

## 1. What we ship

One pipeline. Three sources of trade ideas go into one scoring engine and come out as one ticket the user signs in Solflare.

| Priority | Piece | Depth by 8 Dec |
|---|---|---|
| 1 | World fair-value scanner with a Phoenix hedge ticket | Full, live, end to end |
| 2 | Solflare signing, World platform fee, Phoenix Flight builder code | Full |
| 3 | MCP server and CLI over the same engine | 3–4 tools |
| 4 | altFINS signal cards | Read-only, from the existing recorder |
| 5 | Copy-trader leaderboard with a skill-vs-luck score | A handful of traders, only if the data is there |

Cut from the bottom if time runs out. Priorities 1 and 2 alone are a complete submission.

### How the core works

- **World Up/Down markets** (for example `WXBTC60M`) pay YES if the window's closing price is at or above its opening price. They settle on a Chainlink 60-second average.
- **Fair value:** the probability of that, from the current Phoenix perp mark price, the window's open price, the time left, and recent realized volatility.
- **Edge:** fair value minus the World ask (or bid), after World fees, Phoenix taker fees (0.035%) and our builder fees.
- **Hedge:** a Phoenix perp order sized to offset the binary's price sensitivity. Shown as optional; near expiry the hedge gets unstable and the ticket says so.
- **Sports markets** (World "Match Result"): fair value from a sharp bookmaker's no-vig line, the method `polysharp` already implements.
- **Size:** fractional Kelly, capped.
- **Proof:** a paper ledger records every flagged idea and its outcome from day 2, so the demo shows a measured result, whatever it is.

### Honest limits to state in the submission

- Short crypto windows are a speed game. `polysharp` deliberately avoided 5-minute crypto arbitrage for that reason. We lead with 60-minute windows and sports, and present the tool as pricing and risk transparency, not a guaranteed edge.
- Our own altFINS backtests showed preset rules losing to costs intraday. altFINS cards show the measured record, not a promise.

## 2. Verified and unverified

**Verified from docs on 2 Dec:**
- World: REST at `api.world.xyz`, orders at `quote-api.world.xyz/order` return a ready-to-sign transaction, submitted through World's "Lander". Every call needs an `x-api-key`. Builder fee via `platformFeeScale` plus a CASH `feeAccount` that must already exist.
- Phoenix: TypeScript SDK `@ellipsis-labs/rise`; instruction builders under `client.ixs`; a trader's positions can be read by wallet address (`getTraderStateSnapshot`).
- Phoenix Flight: register a builder on-chain, set a fee in basis points, route orders through the SDK.

**Not verified — check on day 1:**
- How to obtain a World API key and how fast.
- Whether Phoenix trader activation needs a referral or allowlist (docs mention "exchange gating").
- Whether Phoenix exposes enough per-trader history to rank traders (priority 5 depends on it).
- Whether World and Phoenix are available in the Netherlands.
- altFINS terms on showing signals in a public product.
- World `/order` returns a pre-built transaction, so the two legs are planned as two transactions approved together in Solflare, not one atomic transaction.

## 3. Reuse from existing repos

Only work built during the hackathon is scored. Reused code is ported in clearly marked commits and listed in the README.

| Source | What we take | Where it lands |
|---|---|---|
| `lpsmurf/polysharp` | `fairvalue/devig.ts`, `sizing/kelly.ts`, `engine/edge-detector.ts`, `engine/ledger.ts`, `engine/paper-engine.ts`, odds provider | `packages/core` |
| `altfins-bots` | `ops/signal_recorder.py` output (`signals.jsonl`), evaluation method, random-control idea | `services/altfins-export`, `packages/core/scoring` |
| `solana-x402-bridge-skill` | Skill packaging, safety-gate pattern, RPC failover | `apps/mcp`, `skill/` |
| `clawdrop-mcp` | MCP server skeleton | `apps/mcp` |

New in the hackathon: World client, Phoenix client, Up/Down pricing model, hedge sizing, ticket builder, web terminal, MCP tools, leaderboard.

## 4. Repository layout

Public repo `lpsmurf/edge-desk`, MIT, TypeScript monorepo with pnpm workspaces.

```
edge-desk/
├── .specify/                  Spec Kit: constitution, templates, scripts
│   └── memory/constitution.md
├── specs/                     one folder per feature (spec.md, plan.md, tasks.md)
├── apps/
│   ├── web/                   Next.js terminal, Solflare wallet adapter
│   └── mcp/                   MCP server + `edge` CLI (same binary)
├── packages/
│   ├── core/                  fair value, edge, sizing, scoring, ledger (pure, no I/O)
│   ├── venue-world/           World REST/WS client, order builder
│   ├── venue-phoenix/         Rise SDK wrapper, hedge order builder, Flight
│   ├── venue-polymarket/      Polymarket public data (read-only): sports reference (spec 016)
│   └── ticket/                turns an idea into unsigned transactions + limits
├── services/
│   ├── recorder/              logs quotes, fair values and outcomes (paper ledger)
│   └── altfins-export/        reads signals.jsonl, writes scored cards
├── skill/                     SKILL.md for MCP clients / Solana Agent Kit
├── docs/                      PLAN.md, architecture.md, security.md, demo-script.md
├── .github/                   workflows, PR and issue templates, dependabot.yml
├── .env.example               empty values only
├── AGENTS.md  README.md  LICENSE  SECURITY.md
```

Rules that keep it clean:
- `packages/core` has no network or wallet code, so it is fully unit-tested.
- Venue packages never import each other; only `ticket` combines them.
- No private key ever reaches a server or the MCP. Servers hold API keys only.

## 5. Spec Kit workflow

Spec Kit (`specify`) is not installed on this Mac yet; install with `uv tool install specify-cli --from git+https://github.com/github/spec-kit.git`, then `specify init --here --ai codex`.

**Constitution** (`.specify/memory/constitution.md`), short, six gates:
1. Non-custodial: the user signs every transaction in their own wallet.
2. Every number shown has a source and a timestamp; stale data is labelled.
3. Edge is always shown after all fees.
4. No performance claim without a ledger entry behind it.
5. Agent surfaces prepare tickets; they never sign or submit.
6. Secrets in Keychain or host env only; `.env.example` stays empty.

**Per feature:** `/speckit.specify` → `/speckit.plan` → `/speckit.tasks` → `/speckit.implement`, one branch and one PR each.

| Spec | Feature | Priority |
|---|---|---|
| `001-world-fair-value` | Market discovery, Up/Down pricing, sports pricing, edge after fees | 1 |
| `002-paper-ledger` | Recorder and outcome tracking | 1 |
| `003-phoenix-hedge` | Hedge sizing and Phoenix order builder | 1 |
| `004-ticket-and-signing` | Two-leg ticket, Solflare approval, fees, limits | 2 |
| `005-web-terminal` | Scanner view, idea card, ticket drawer, ledger view | 2 |
| `006-mcp-cli` | `list_ideas`, `explain_idea`, `prepare_ticket`, `ledger_summary` | 3 |
| `007-altfins-cards` | Signal cards with measured record | 4 |
| `008-copy-leaderboard` | Trader snapshots and skill-vs-luck score | 5 |

## 6. GitHub setup

- **Branches:** `main` protected (PR required, CI must pass, no force push). Feature branches named after the spec, e.g. `001-world-fair-value`.
- **Commits:** plain subject and body, author `lpsmurf <littleplu@gmail.com>`, no co-author or "generated with" lines.
- **Issues:** one per spec, plus a "hackathon submission" milestone. Tasks from `tasks.md` become a checklist in the issue.
- **CI (`.github/workflows/ci.yml`):** install, lint, typecheck, unit tests, build, and a secret scan (gitleaks).
- **Templates:** PR template with "spec link, what changed, how tested, screenshots"; bug and feature issue templates.
- **Housekeeping:** Dependabot for npm and Actions, secret scanning and push protection on, `SECURITY.md` with a contact at info@hfsp.xyz.
- **Release:** tag `v0.1.0-hackathon` at submission; the README has a "Built during the hackathon" section listing new work and ported code.
- **Deploy:** web on Vercel; recorder on the Mac Mini or homelab.

## 7. Day by day

| Day | Goal | Done when |
|---|---|---|
| Wed 2 Dec | Repo, Spec Kit, constitution, CI. Request World API key. Read-only spikes for both venues | CI green on `main`; a script prints a live World market and a Phoenix mark price |
| Thu 3 Dec | Specs 001 and 002 | Scanner lists live markets with fair value and edge; recorder is logging |
| Fri 4 Dec | Specs 003 and 004 | One small real hedged trade signed in Solflare, with builder fees landing |
| Sat 5 Dec | Spec 005 | Terminal deployed; a stranger can go from idea to ticket |
| Sun 6 Dec | Specs 006 and 007 | An MCP client lists ideas and prepares a ticket through the MCP |
| Mon 7 Dec | Spec 008 if data allows. Security review, fixes, README, demo script | `cso` findings fixed or documented; release candidate tagged |
| Tue 8 Dec | Record video, submit by 12:00 ET | Submission confirmed, four hours of buffer |

**Checkpoint Fri evening:** if the real hedged trade is not working, drop specs 007 and 008 and spend the weekend on the core.

## 8. Who builds what

The build session runs as an orchestrator: it owns the specs, reviews every PR, and hands each task to the cheapest agent that can do it.

| Work | Agent | Model |
|---|---|---|
| Specs, architecture decisions, pricing model design, PR review, merge | Orchestrator (main session) | AI agent |
| Mapping code to port from `polysharp` and `altfins-bots` | `core-investigator` | AI agent |
| API and SDK doc lookups (World, Phoenix Rise, Solflare adapter) | `main-researcher` | AI agent |
| Well-specified code: venue clients, ticket builder, web views, MCP tools | `implementer` | AI agent |
| Hard or risky code: Up/Down pricing, hedge sizing, transaction assembly | `implementer` | AI agent |
| Running tests, builds and linters against `main` | `qa-test` | AI agent |
| Independent diff review before each PR | `code-review` | AI agent |
| Second opinion on transaction and fee code; bulk mechanical work (CI, templates, test scaffolds) | Codex, through the AX task board (`delegate-work`) | Codex default |

Rules:
- One worktree per concurrent task (`wt switch -c`), one branch and one PR per spec.
- Two agents never write the same files at once; `packages/core` is finished before venue work fans out.
- Anything that touches signing or fees gets a Codex review on top of the AI code review.
- No agent runs with approvals bypassed.

Setup still missing on this Mac: `pnpm` (`npm i -g pnpm` or `corepack enable`) and Spec Kit's `specify`.

## 9. Security

- Agent and server code builds unsigned transactions only; the wallet shows and signs them.
- Tickets carry hard limits: max size, max slippage, expiry; the web app re-checks the quote before asking for a signature.
- World and odds API keys stay server-side behind a thin proxy with rate limits.
- Monday: run the `cso` skill and `security-review` on the release branch. The Cloudflare connector needs authorizing via `/mcp` before it can be used.

## 10. What Luis needs to do

1. Request a World API key today (blocks priority 1).
2. Activate a Phoenix trader account and fund it with a small amount of USDC.
3. Register a Flight builder at flight.phoenix.trade and choose a fee.
4. Create a CASH token account for the World fee wallet.
5. Claim the free Helius RPC plan from the hackathon page.
6. Confirm World and Phoenix are usable from the Netherlands.
7. Confirm the name, and that the repo should be public from day 1.
