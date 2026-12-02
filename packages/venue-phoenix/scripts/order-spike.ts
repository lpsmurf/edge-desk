// Order-building spike (spec 003, T003). Run: pnpm --filter @edge-desk/venue-phoenix spike:order
// Finds a live Phoenix trader from a recent SOL fill (fee payer of that transaction), builds a
// one-lot unsigned market order for it, decodes it, and simulates it with sigVerify: false.
// Nothing is signed or sent; no keys are involved. Optional: SOLANA_RPC_URL, CU_LIMIT,
// PHOENIX_TRADER (skip the search).
import { PhoenixHttpClient } from "@ellipsis-labs/rise";
import { createSolanaRpc, type Signature } from "@solana/kit";
import { previewMargin } from "../src/margin.ts";
import { buildMarketOrderTx, canPlaceMarketOrder, DEFAULT_SOLANA_RPC_URL, decodeTx } from "../src/orders.ts";

const rpcUrl = process.env.SOLANA_RPC_URL ?? DEFAULT_SOLANA_RPC_URL;
const rpc = createSolanaRpc(rpcUrl);
const api = new PhoenixHttpClient({ apiUrl: "https://perp-api.phoenix.trade" });
const symbol = "SOL";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Signers of recent SOL fills that have an active Phoenix account with collateral. */
async function findLiveTrader(): Promise<string> {
  const fills = await api.trades().getMarketFills(symbol, { limit: 25 });
  const seen = new Set<string>();
  for (const fill of fills.data) {
    if (seen.has(fill.transactionSignature)) continue;
    seen.add(fill.transactionSignature);
    await sleep(500); // public RPC rate limit
    const tx = await rpc
      .getTransaction(fill.transactionSignature as Signature, {
        encoding: "json",
        maxSupportedTransactionVersion: 0,
        commitment: "confirmed",
      })
      .send();
    if (!tx) continue;
    const msg = tx.transaction.message;
    const signers = msg.accountKeys.slice(0, msg.header.numRequiredSignatures);
    for (const signer of signers) {
      if (seen.has(signer)) continue;
      seen.add(signer);
      const state = await api.traders().getTraderStateSnapshot(signer, { traderPdaIndex: 0 });
      const collateral = Number(state.snapshot.subaccounts[0]?.collateral ?? "0");
      console.log(
        `candidate ${signer} state=${state.snapshot.capabilities.state} collateralLots=${collateral}`,
      );
      if (canPlaceMarketOrder(state.snapshot) && collateral > 0) return signer;
    }
  }
  throw new Error("no active trader with collateral among recent fills");
}

const authority = process.env.PHOENIX_TRADER ?? (await findLiveTrader());
const { txBase64, summary } = await buildMarketOrderTx(
  { authority, symbol, side: "short", baseUnits: "0.01", maxSlippageBps: 50 },
  { rpcUrl, ...(process.env.CU_LIMIT ? { computeUnitLimit: Number(process.env.CU_LIMIT) } : {}) },
);
console.log("summary", JSON.stringify(summary, null, 2));
console.log("decoded", JSON.stringify(decodeTx(txBase64)));

const sim = await rpc
  .simulateTransaction(txBase64 as never, {
    encoding: "base64",
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "confirmed",
  })
  .send();
console.log(
  "simulate.err",
  JSON.stringify(sim.value.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
);
console.log("simulate.unitsConsumed", String(sim.value.unitsConsumed));
for (const line of sim.value.logs ?? []) console.log("  log", line);

const margin = await previewMargin(authority, symbol, "short", "0.01", { maxSlippageBps: 50 });
console.log("margin", JSON.stringify(margin));
