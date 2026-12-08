# Demo script (3 minutes, recorded)

One take, screen recording with voice. Left half: your AI agent (any MCP client) with World's MCP (via PayBox) and Edge Desk's
MCP connected. Right half: browser (World market page, the Edge Desk web app, PayBox, Solflare).
Every number said aloud is on screen with its source. Commands run from the repo root.

**The story in one line:** is this World price right? Edge Desk prices it, shows its evidence, prepares the
trade, and you approve it. Agents prepare, humans approve.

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
- [ ] PayBox: the trading wallet is granted to the agent with approval mode **"Complete transactions in
      PayBox"**, so every order waits for you. It holds at least $2 USDC and about 0.03 SOL for fees.
- [ ] You are in a country where World is available, with no VPN. PayBox checks your location before you
      sign (README, "Where you can trade"). If you are not, beat 3 stops at the prepared ticket: say so.
- [ ] Solflare extension installed and unlocked, on the wallet you will show. Small USDC balance on Phoenix
      only if you plan to sign the hedge.
- [ ] Web app running: `pnpm --filter @edge-desk/web dev` → http://127.0.0.1:3055 loads; the Evidence tab
      opens with "Is World more accurate than Polymarket?".
- [ ] Pick the market right before recording: the current hourly BTC Up/Down market (`WXBTC60M-…`) with
      **more than 10 minutes to close** (the book hedge excludes positions closer than that) and not inside the
      final 60-second TWAP window. Start recording in the first few minutes after the hour: prices are
      closest to fair then.
- [ ] Solscan tab open on the backup trade (see "Fallbacks") in case the live trade can't be placed.
- [ ] Fallback files prepared (see "Fallbacks" below), terminal tab open.
- [ ] Notifications off, browser zoom 125%, terminal font large.

**Prices move every few seconds.** A 1¢ edge can vanish while you talk. Do beats 2 and 3 back to back and
approve within about a minute of preparing the ticket. If the edge is gone, say so: "no edge, no ticket" is
the product working.

## Beats

| Time | On screen | Command / prompt / click | Presenter says |
|---|---|---|---|
| 0:00–0:20 Hook | World market page for the hourly BTC Up/Down market, order book visible | Scroll to the book; point at the bid and ask | "This is a live World market: will Bitcoin close the hour up? The book is thin, about ten dollars a level, and the spread is wide. So: is this price right? Edge Desk answers that, and prepares the trade if it isn't." |
| 0:20–0:55 Evaluate | Your AI agent: World MCP calls, then the Edge Desk verdict. Then the web app scanner; click the same market's idea card | Prompt: *"Read the current hourly BTC Up/Down market on World with world_get_markets and world_orderbook, then evaluate it with Edge Desk's evaluate_world_market for a $1 stake. Show the verdict, fair value, edge after fees, and every input with its source and age."* | "The agent reads World through World's own MCP and hands the raw data to Edge Desk. Edge Desk prices it from Phoenix: Bitcoin's price, how much it's moving, and the gap to the Chainlink price World settles on. Here's the fair value, the price we'd actually fill at after walking the book, the fees, and the edge. Every input has a source and an age. The same idea in the app also shows Polymarket's live price for the identical window, as a second opinion. 'No edge' is a normal answer, and often the honest one." |
| 0:55–1:25 World trade | Your AI agent: `prepare_world_order` output; then PayBox's approval page; then the confirmed transaction | Prompt: *"If there is an edge, prepare the World order ticket and show me the warning."* After reading it: *"Go ahead: re-check it with check_world_order and submit it once to PayBox."* Switch to PayBox: check the side and price, then approve. Show the confirmed transaction. (No edge, or not in an eligible country: stop at the ticket.) | "Edge Desk prepares the order: which outcome, how much, the most it will pay, and a two-minute expiry. It never submits. My own session submits it once, after I say go, and nothing happens until I approve it here in PayBox. PayBox fetches a fresh price before I sign, so I check it one last time. Approved, and it's on-chain. Edge Desk never held a key." |
| 1:25–2:00 Hedge | Your AI agent: `world_book_exposure`; then the web app with the Phoenix drawer and Solflare | Prompt: *"Read my World positions, compute the BTC exposure with world_book_exposure, and open the suggested Phoenix hedge in the wallet app."* Click the link from `open_order_in_wallet`, click **Get quote**, show the Solflare review. Signing is optional. | "That World position is a bet on Bitcoin. Edge Desk turns it into a Bitcoin exposure and suggests an offsetting Phoenix perp, capped at a hundred dollars. The order opens pre-filled. I get a fresh quote, and Solflare shows exactly what I'd sign. The transaction was checked against its summary before the wallet saw it." |
| 2:00–2:30 Evidence | Web app Evidence tab: "Is World more accurate than Polymarket?" first; then terminal calibration and market-maker output | Click **Evidence**. Then `pnpm --filter @edge-desk/recorder world-calibration --in fixtures/world-history --basis=open --no-write` and `pnpm --filter @edge-desk/recorder world-mm-sim --in fixtures/world-history --no-write` | "Does it hold up? First: World's crypto markets are more accurate than Polymarket's. On almost 2,500 identical markets, World's price beat Polymarket's on every coin, hourly and 15-minute. Our own model, on 625 settled hourly markets: Brier score 0.148, World's price 0.145. Level with World, not better, and we say so. Our suggested quotes are about 13 cents wide where World's are 20; simulated over the same month, that runs from minus 2,380 dollars to plus 163 at best. That's why market making stays advisory. For sports, 246 of 260 World games matched to Polymarket, every match checked." |
| 2:30–2:45 Safety | README: Safety section, then the "Where you can trade" notice | Scroll | "Hard caps: a hundred dollars a ticket, fixed Phoenix size caps, a mark-versus-oracle check. Every money-path change was reviewed by Codex until it shipped; a full security audit found nothing above low, and those are fixed. 1,160 tests pass. Trading only works where World is available; the pricing and evidence work anywhere." |
| 2:45–3:00 Close | README top, tool table | — | "Edge Desk: World markets priced against Phoenix, edge after fees, tickets you approve in PayBox and Solflare. Agents prepare, humans approve. It's open source, MIT, link below." |

## If the trade can't be shown live

A real trade was placed through this exact flow on 2026-12-08: $1 of YES on
`WXBTC15M-26DEC081915-15` ("BTC price up in next 15 mins?"), prepared by the agent, approved and signed by
the user in PayBox, confirmed at 19:24:33 UTC. Transaction:
`5Pa3D2Ww2U8P3r31knvfiwfd6w7qg5p1RK9HFdmszyTX5zhYPHuiUVjfzsP9LpR3z25ozqm9ERHzgY71Y18wh7Ck`
(https://solscan.io/tx/5Pa3D2Ww2U8P3r31knvfiwfd6w7qg5p1RK9HFdmszyTX5zhYPHuiUVjfzsP9LpR3z25ozqm9ERHzgY71Y18wh7Ck).
Show it on Solscan and say: "Here's one we placed earlier through the same flow."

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
| World trade (0:55) | No edge, no PayBox grant, or region blocked | Show the `prepare_world_order` refusal or ticket; do not submit. Then show the backup trade on Solscan | "No edge, no ticket" is the point |
| World positions (1:25) | Test wallet holds no positions | `node apps/mcp/dist/cli.js book --positions-json "$D/book.json"` | BTC delta of 50 recorded barrier YES contracts and a capped partial Phoenix hedge (dummy wallet) |
| Wallet hand-off (1:25) | Link not produced | `node apps/mcp/dist/cli.js open BTC long 0.002 --slippage 30 --note "hedge demo"` (add `--print` to only print the link) | Web app opens with the Phoenix drawer pre-filled; review in Solflare |
| Evidence (2:00) | — | Already offline: both commands read committed fixtures | Same numbers every run |

Not verifiable without the user's wallet and PayBox grant: the World MCP read, `prepare_world_order` on a live
edge, the PayBox approval (done once for real on 2026-12-08, see above), `world_book_exposure` on real positions, and the Solflare review screen. Rehearse
those once before recording.
