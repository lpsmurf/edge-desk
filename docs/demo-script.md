# Demo script (3 minutes, recorded)

One take, screen recording with voice. Left half: your AI agent (any MCP client) with World's MCP (via PayBox) and Edge Desk's
MCP connected. Right half: browser (World market page, then the Edge Desk web app with Solflare).
Every number said aloud is on screen with its source. Commands run from the repo root.

## Pre-flight checklist (15 minutes before recording)

- [ ] `pnpm install && pnpm build` exits 0 on the commit being submitted.
- [ ] World API key in the Keychain (only for the `ideas` fallback and the web scanner):
      `security find-generic-password -s edge-desk-world-api-key >/dev/null && echo ok` prints `ok`
      (this checks the entry exists without printing the key).
- [ ] `.env` at the repo root contains `EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT=0`
      (World's docs: no protocol fee, https://docs.world.xyz/concepts/fees.md). Without it every verdict says
      "fees unverified" and no stake is suggested.
- [ ] `node apps/mcp/dist/cli.js ideas --min-edge 0.02` prints `dataMode=live` and `World data: LIVE`.
- [ ] The MCP client lists both servers (`/mcp`): `edge-desk` (11 tools) and World via PayBox.
- [ ] PayBox: an **approval-gated** grant for World exists, created by you in PayBox. If not, beat 3 stops at
      the prepared ticket (say so on camera).
- [ ] Solflare extension installed and unlocked, on the wallet you will show. Small USDC balance on Phoenix
      only if you plan to sign.
- [ ] Web app running: `pnpm --filter @edge-desk/web dev` → http://127.0.0.1:3055 loads.
- [ ] Pick the market right before recording: the current hourly BTC Up/Down market (`WXBTC60M-…`) with
      **more than 10 minutes to close** (the book hedge excludes positions closer than that) and not inside the
      final 60-second TWAP window. If the hour is about to roll, wait for the next market to open and give it a
      minute to get quotes.
- [ ] Fallback files prepared (see "Fallbacks" below), terminal tab open.
- [ ] Notifications off, browser zoom 125%, terminal font large.

## Beats

| Time | On screen | Command / prompt / click | Presenter says |
|---|---|---|---|
| 0:00–0:20 Hook | World market page for the hourly BTC Up/Down market, order book visible | Scroll to the book; point at the bid and ask | "This is a live World market: will BTC close the hour up? The book is thin, about ten dollars a level, and the spread is wide. So: is this price right? Edge Desk answers that, and prepares the trade if it isn't." |
| 0:20–0:55 Evaluate | Your AI agent (MCP client). World MCP calls, then the Edge Desk verdict | Prompt: *"Read the current hourly BTC Up/Down market on World with world_get_markets and world_orderbook, then evaluate it with Edge Desk's evaluate_world_market for a $10 stake. Show the verdict, fair value, edge after fees, and every input with its source and age."* | "The agent reads World through World's own MCP and hands the raw data to Edge Desk. Edge Desk prices it from Phoenix: BTC spot, volatility, and the gap between Phoenix and the Chainlink price World settles on. Here's fair value, the price we'd actually fill at after walking the book, fees, and the edge. Every input has a source and an age. 'No edge' is a normal answer, and often the honest one." |
| 0:55–1:25 World ticket | Your AI agent: `prepare_world_order` output; then PayBox approval screen | Prompt: *"If there is an edge, prepare the World order ticket and show me the warning."* Then, after reading it: *"Go ahead: re-check it with check_world_order and submit it once to PayBox."* Switch to PayBox, show the pending request; approve or deny. (No edge or no grant: stop at the ticket.) | "Edge Desk prepares the order: which outcome, size, max slippage, max price, and a two-minute expiry. It never submits. My own session submits it once, after I say go, and I approve or deny it here in PayBox. Edge Desk never holds a PayBox credential." |
| 1:25–2:00 Hedge | Your AI agent: `world_book_exposure`; then the web app with the Phoenix drawer and Solflare | Prompt: *"Read my World positions, compute the BTC exposure with world_book_exposure, and open the suggested Phoenix hedge in the wallet app."* Click the link from `open_order_in_wallet`, click **Get quote**, show the Solflare review. Signing is optional. | "The World position is a bet on BTC. Edge Desk turns the book into a BTC delta and suggests an offsetting Phoenix perp, capped at a hundred dollars. The order opens pre-filled. I check it, get a fresh quote, and Solflare shows exactly what I'd sign. The transaction bytes were checked against the summary before the wallet saw them." |
| 2:00–2:30 Evidence | Terminal: calibration output, then market-maker summary; then README Evidence section | `pnpm --filter @edge-desk/recorder world-calibration --in fixtures/world-history --basis=open --no-write` then `pnpm --filter @edge-desk/recorder world-mm-sim --in fixtures/world-history --no-write` | "Does the model hold up? On 625 settled hourly markets over 30 days, its Brier score is 0.148, World's mid is 0.145. Level with World, not better. Our suggested quotes are about 13 cents wide where World's are 20; simulated over the same month, that runs from minus 2,380 dollars, when we only get filled as the price runs through us, to plus 163 at best. That's why market making stays advisory. And World's crypto markets are more accurate than Polymarket's: on almost 2,500 identical markets, World's price beat Polymarket's on every coin, hourly and 15-minute. Every idea card shows Polymarket's live price for the same window. For sports, 246 of 260 World games matched to Polymarket, every match checked." |
| 2:30–2:45 Safety | README Safety section | Scroll | "Hard caps: a hundred dollars a ticket, fixed Phoenix size caps, a mark-versus-oracle check. Every money-path change was reviewed by Codex until it shipped; a full security audit found nothing above low, and those are fixed. 1125 tests pass." |
| 2:45–3:00 Close | README top, tool table | — | "Edge Desk: World markets priced against Phoenix, edge after fees, tickets you approve in PayBox and Solflare. Agents prepare, humans approve. It's open source, MIT, link below." |

## Fallbacks

Recorded fixtures are stale on purpose (recorded 3 Dec 2026), so Edge Desk labels them stale or closed.
Say so on camera: "this is recorded data, so Edge Desk refuses to act on it."

Prepare the fallback files once (fresh `read_at`; World data from `packages/venue-world/fixtures/mcp/`):

```bash
F=packages/venue-world/fixtures/mcp; D=${TMPDIR:-/tmp}/edge-demo; mkdir -p "$D"
node -e '
const fs = require("fs"), [F, D] = process.argv.slice(1), now = new Date().toISOString();
const j = (p) => JSON.parse(fs.readFileSync(`${F}/${p}.json`, "utf8"));
const b45 = j("WXBTCYR-26LOW-B45K.market"), mint = Object.values(b45.accounts)[0].yesMint;
const W = "So11111111111111111111111111111111111111112"; // dummy public address, demo only
fs.writeFileSync(`${D}/hourly.json`, JSON.stringify({ market: j("WXBTC60M-26DEC031600-60.market"),
  orderbook: j("WXBTC60M-26DEC031600-60.orderbook"), read_at: now }));
fs.writeFileSync(`${D}/barrier.json`, JSON.stringify({ market: b45,
  orderbook: j("WXBTCYR-26LOW-B45K.orderbook"), read_at: now }));
fs.writeFileSync(`${D}/book.json`, JSON.stringify({ wallet: W, positionsReadAt: now,
  rawPositions: { ...j("positions/world_positions.empty"), address: W, as_of: now },
  positions: [{ market: b45, mint, side: "yes", contracts: 50, source: "recorded fixture", readAt: now }],
  ytdExtremes: { "WXBTCYR-26LOW-B45K": { kind: "low", valueUsd: 47000, source: "demo value", observedAt: now } } }));
' "$F" "$D"
```

`book.json` has fresh timestamps; regenerate it if more than 2 minutes pass before you run it.

| Live step | If it fails | Fallback command | What it shows |
|---|---|---|---|
| World MCP / PayBox read (0:20) | PayBox or World MCP down | `node apps/mcp/dist/cli.js ideas --min-edge 0.02` | Live ideas from World's REST API (Keychain key) with fair value, net edge and data ages |
| Same, World down | No World key or World unreachable (Phoenix still reachable: Edge Desk reads Phoenix live) | `node apps/mcp/dist/cli.js evaluate --world-json "$D/hourly.json" --stake 10` | Full evaluation on the recorded hourly book; verdict `NOT-ACTIONABLE` (market closed), all inputs with sources. With no network at all it returns "Phoenix reference unavailable": use the screen recording instead |
| Barrier pricing (optional) | — | `node apps/mcp/dist/cli.js evaluate --world-json "$D/barrier.json" --stake 10 --ytd-low 47000 --ytd-source "demo value" --ytd-observed-at "$(date -u +%Y-%m-%dT%H:%M:%SZ)"` | Touch fair value, both sides filled through the book, verdict `STALE` (recorded book) |
| World ticket (0:55) | No edge, or no PayBox grant | Show the `prepare_world_order` refusal or ticket; do not submit | "No edge, no ticket" is the point |
| World positions (1:25) | Test wallet holds no positions | `node apps/mcp/dist/cli.js book --positions-json "$D/book.json"` | BTC delta of 50 recorded barrier YES contracts and a capped partial Phoenix hedge (dummy wallet) |
| Wallet hand-off (1:25) | Link not produced | `node apps/mcp/dist/cli.js open BTC long 0.002 --slippage 30 --note "hedge demo"` (add `--print` to only print the link) | Web app opens with the Phoenix drawer pre-filled; review in Solflare |
| Evidence (2:00) | — | Already offline: both commands read committed fixtures | Same numbers every run |

Not verifiable without the user's wallet and PayBox grant: the World MCP read, `prepare_world_order` on a live
edge, the PayBox approval, `world_book_exposure` on real positions, and the Solflare review screen. Rehearse
those once before recording.
