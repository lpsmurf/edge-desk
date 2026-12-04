#!/usr/bin/env node
// `edge` CLI over the same handlers as the MCP server. Read-only; never signs.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseCliArgs } from "./cli-args.js";
import { ytdFromFlags, ytdFromJson } from "./cli-ytd.js";
import { loadLocalEnvAtStartup } from "./env-file.js";
import { evaluationText, ideaRow } from "./format.js";
import { createHandlers } from "./handlers.js";
import { openOrderInWallet } from "./handoff.js";

// Local settings from the repo-root .env (gitignored); variables already set in the shell win.
loadLocalEnvAtStartup();

const USAGE = `usage: edge <command> [--json]
  ideas [--min-edge 0.02]   ranked ideas
  explain <id>              inputs and fees for one idea
  ticket <id>               prepare a ticket (never signs)
  calibration               ledger report: calibration, paper entries, basis
  evaluate --world-json <file|-> --stake <usd>
                            evaluate one World market read through World's MCP. The JSON holds
                            { market, orderbook, read_at } (raw world_get_markets / world_orderbook
                            output) and may carry stakeUsd, bankrollUsd, kellyFraction. Phoenix is
                            read live. Nothing is signed or traded.
      [--ytd-low <usd> | --ytd-high <usd>] --ytd-source <text> --ytd-observed-at <iso8601 with Z/offset>
                            barrier (year low/high) markets: the year-to-date extreme and where it
                            came from; observed-at is required. Or ytdExtreme in the JSON.
  book --positions-json <file|->
                            BTC delta of a World book and a suggested Phoenix hedge. The JSON holds
                            { wallet, positionsReadAt, positions, rawPositions?, ytdExtremes?,
                            phoenixAuthority?, maxSlippageBps? } as for the world_book_exposure tool.
                            Phoenix is read live. Nothing is built, signed or traded.
  open <symbol> <long|short> <size> [--slippage 30] [--note "..."] [--print]
                            open a pre-filled Phoenix order in the web app (EDGE_DESK_URL,
                            default http://localhost:3055); you review and approve in Solflare.
                            --print only prints the link. Never signs.
exit codes: 0 ok, 1 error or refused, 2 usage, 3 unavailable (e.g. no ledger yet)`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseCliArgs(argv);
  const [cmd, arg] = positionals;
  if (values.help || !cmd) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  const h = createHandlers();
  const out = (data: unknown, human: () => void) =>
    values.json ? console.log(JSON.stringify(data, null, 2)) : human();

  switch (cmd) {
    case "ideas": {
      const minNetEdge = values["min-edge"] === undefined ? undefined : Number(values["min-edge"]);
      if (minNetEdge !== undefined && !Number.isFinite(minNetEdge))
        throw new Error("--min-edge must be a number");
      const r = await h.listIdeas({ minNetEdge });
      out(r, () => {
        console.log(`# dataMode=${r.dataMode} generated ${r.generatedAt}`);
        for (const n of r.notes) console.log(`# ${n}`);
        for (const f of r.coverage.failed)
          console.log(`# WARNING World series ${f.series} FAILED: ${f.error}`);
        for (const e of r.errors)
          console.log(
            `# WARNING ${e.source === "world" ? "World" : `Phoenix ${e.asset}`} FAILED: ${e.error}`,
          );
        const nowMs = Date.now();
        for (const i of r.ideas) console.log(ideaRow(i, nowMs));
        if (r.ideas.length === 0) console.log("(no ideas)");
      });
      return 0;
    }
    case "explain": {
      if (!arg) throw new Error("usage: edge explain <id>");
      const r = await h.explainIdea({ id: arg });
      out(r, () => console.log(JSON.stringify(r, null, 2)));
      return 0;
    }
    case "ticket": {
      if (!arg) throw new Error("usage: edge ticket <id>");
      const r = await h.prepareTicket({ id: arg });
      out(r, () => console.log(`${r.status}: ${"reason" in r ? r.reason : r.description}`));
      return r.status === "refused" ? 1 : 3;
    }
    case "evaluate": {
      const file = values["world-json"];
      if (!file) throw new Error("usage: edge evaluate --world-json <file|-> --stake <usd>");
      const raw = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8")) as Record<string, unknown>;
      const stake = values.stake === undefined ? raw.stakeUsd : Number(values.stake);
      if (typeof stake !== "number" || !Number.isFinite(stake)) {
        throw new Error("pass --stake <usd> (or stakeUsd in the JSON)");
      }
      const opt = (k: string) => (typeof raw[k] === "number" ? (raw[k] as number) : undefined);
      const ytdExtreme = ytdFromFlags(values) ?? ytdFromJson(raw.ytdExtreme);
      const r = await h.evaluateWorldMarket({
        market: raw.market,
        orderbook: raw.orderbook,
        read_at: typeof raw.read_at === "string" ? raw.read_at : "",
        stakeUsd: stake,
        bankrollUsd: opt("bankrollUsd"),
        kellyFraction: opt("kellyFraction"),
        ytdExtreme,
        ...(raw.event === undefined ? {} : { event: raw.event }),
      });
      out(r, () => {
        if (!r.ok) return console.log(`refused: ${r.reason}`);
        console.log(
          `# ${r.snapshotSource}; evaluation ${r.evaluationId} (input hash ${r.inputHash.slice(0, 16)})`,
        );
        for (const line of evaluationText(r.evaluation)) console.log(line);
        for (const n of r.notes) console.log(`# ${n}`);
      });
      return r.ok ? 0 : 1;
    }
    case "book": {
      const file = values["positions-json"];
      if (!file) throw new Error("usage: edge book --positions-json <file|->");
      const raw = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8")) as Record<string, unknown>;
      const r = await h.worldBookExposure({
        wallet: typeof raw.wallet === "string" ? raw.wallet : "",
        positionsReadAt: typeof raw.positionsReadAt === "string" ? raw.positionsReadAt : "",
        positions: raw.positions,
        ...(raw.rawPositions === undefined ? {} : { rawPositions: raw.rawPositions }),
        ytdExtremes: raw.ytdExtremes as Parameters<typeof h.worldBookExposure>[0]["ytdExtremes"],
        phoenixAuthority: typeof raw.phoenixAuthority === "string" ? raw.phoenixAuthority : undefined,
        maxSlippageBps: typeof raw.maxSlippageBps === "number" ? raw.maxSlippageBps : undefined,
      });
      out(r, () => {
        if (!r.ok) return console.log(`refused: ${r.reason}`);
        console.log(`# wallet ${r.wallet.address}: ${r.wallet.confirm}`);
        for (const l of r.lines) {
          console.log(
            `${l.id} ${l.side.toUpperCase()} x${l.contracts}: ${l.status} delta ${l.deltaBtc.toFixed(6)} BTC ($${l.deltaUsd.toFixed(2)})${l.reason ? ` - ${l.reason}` : ""}`,
          );
        }
        console.log(
          `net ${r.net.netDeltaBtc.toFixed(6)} BTC; hedgeable ${r.net.hedgeableDeltaBtc.toFixed(6)} BTC`,
        );
        const hg = r.hedge;
        console.log(
          hg === null
            ? "hedge: none (no line is eligible)"
            : hg.side === null
              ? `hedge: ${hg.reason}`
              : `${hg.indicativeOnly ? "indicative" : "suggested"} hedge: ${hg.side} ${hg.baseUnits} BTC on Phoenix${hg.reason ? ` (${hg.reason})` : ""}`,
        );
        console.log(`# hedge signer: ${r.wallet.hedgeSigner}`);
        console.log(`# ${r.warning}`);
        for (const n of r.notes) console.log(`# ${n}`);
      });
      return r.ok ? 0 : 1;
    }
    case "open": {
      const [, symbol, side, size] = positionals;
      if (!symbol || !side || size === undefined)
        throw new Error(
          "usage: edge open <symbol> <long|short> <size> [--slippage 30] [--note ...] [--print]",
        );
      if (side !== "long" && side !== "short") throw new Error('side must be "long" or "short"');
      const r = openOrderInWallet({
        symbol,
        side,
        baseUnits: size.trim() === "" ? Number.NaN : Number(size),
        ...(values.slippage === undefined ? {} : { maxSlippageBps: Number(values.slippage) }),
        ...(values.note === undefined ? {} : { note: values.note }),
      });
      if (values.print) {
        out(r, () => console.log(r.url));
        return 0;
      }
      console.log(`${r.summary}\n${r.url}`);
      const opener =
        process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
      await new Promise<void>((resolve, reject) =>
        execFile(opener, [r.url], (err) => (err ? reject(err) : resolve())),
      );
      console.log(r.note);
      return 0;
    }
    case "calibration": {
      const r = await h.ledgerSummary();
      out(r, () =>
        console.log(r.available ? r.report : `not available: ${r.reason}\ncreate it with: ${r.command}`),
      );
      return r.available ? 0 : 3;
    }
    default:
      console.error(`unknown command "${cmd}"\n${USAGE}`);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`edge: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
