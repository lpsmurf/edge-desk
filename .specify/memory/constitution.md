# Edge Desk Constitution

## Core Principles

### I. Non-custodial, always
The user signs every transaction in their own wallet (Solflare first). No server, CLI, MCP tool or agent
ever holds, receives or asks for a private key or seed phrase. Code builds **unsigned** transactions only.

### II. Every number has a source and a time
Every price, probability, fee and edge shown to a user carries its source (World, Phoenix, bookmaker,
altFINS) and the timestamp it was read. Data older than its freshness limit is labelled stale and cannot
be turned into a ticket.

### III. Edge is shown after all costs
Edge = fair value minus executable price, after World protocol and platform fees, Phoenix taker fees,
builder fees and expected slippage. A gross edge is never displayed on its own.

### IV. No claim without a ledger entry
Any performance statement (hit rate, PnL, CLV, "skill") must be computed from the paper or live ledger
and link to the entries behind it. Backtests are labelled as backtests.

### V. Agents prepare, humans approve
Agent surfaces (MCP, CLI, skill) may list ideas, explain them and prepare tickets. They never sign or
auto-execute. Every ticket has a max size, max slippage and an expiry.

One exception to "never submit" (v1.1.0): the user's own agent session may submit an Edge Desk ticket into
a wallet provider's **approval queue** (for example a PayBox approval-gated grant), only when all hold:
- the user created the grant themselves, in the provider's interface, and it requires their approval per order;
- the user gave an explicit go-ahead for that ticket in the session, and the ticket passed a fresh re-check;
- the ticket is submitted once, and the user approves or denies it in the provider, not in Edge Desk.
Edge Desk's own code never calls a provider's trading tool and never holds a provider credential.
Autonomous grants (no per-order approval) are not allowed.

### VI. Pure core, thin edges
`packages/core` is pure TypeScript with no network, filesystem, env or wallet access, and is unit
tested. Venue packages never import each other; only `packages/ticket` combines them.

## Security Requirements

- Secrets live in macOS Keychain or host environment variables. Only an empty `.env.example` is committed.
- API keys (World, odds providers) stay server-side behind a rate-limited proxy; never shipped to the browser.
- Before a ticket is shown for signing, the quote is re-fetched and checked against the ticket's limits.
- Any change to transaction building, fees or signing gets a second review (Codex) in addition to the the agent review.
- `cso` / `security-review` run on the release branch before submission.

## Development Workflow

- Spec Kit flow per feature: specify → (clarify) → plan → tasks → implement, in `specs/NNN-name/`.
- One branch and one PR per spec, branch named after the spec. `main` only changes through PRs with green CI.
- CI runs lint, typecheck, unit tests, build and a secret scan.
- Commits: plain subject and body; author `lpsmurf <littleplu@gmail.com>`.
- Code ported from earlier projects is ported in its own commit, named in the message and listed in the README.

## Governance

This constitution overrides other practices in this repo. Every PR description states which principles
it touches. Amendments need a PR that updates this file and bumps the version.

**Version**: 1.1.0 | **Ratified**: 2026-12-02 | **Last Amended**: 2026-12-03
