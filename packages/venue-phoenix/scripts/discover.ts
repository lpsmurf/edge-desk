// Live discovery spike. Run: pnpm --filter @edge-desk/venue-phoenix exec tsx scripts/discover.ts
// Read-only: public Phoenix API + Solana RPC (SOLANA_RPC_URL or public mainnet). No keys.
import { discoverActiveTraders, getTraderFills, PUBLIC_RPC_URL } from "../src/traders.ts";

const rpcUrl = process.env.SOLANA_RPC_URL ?? PUBLIC_RPC_URL;
const DAY = 86_400_000;
const t0 = Date.now();
const found = await discoverActiveTraders({
  rpcUrl,
  sinceMs: t0 - 7 * DAY,
  maxSignatures: Number(process.env.MAX_SIGS ?? 400),
  onProgress: (n, a) =>
    n % 10 === 0 &&
    console.error(`  ${((Date.now() - t0) / 1000).toFixed(0)}s scanned=${n} authorities=${a}`),
  maxAuthorities: Number(process.env.MAX_AUTH ?? 80),
});
const secs = ((Date.now() - t0) / 1000).toFixed(1);
console.log(
  `rpc=${process.env.SOLANA_RPC_URL ? "env" : "public"} authorities=${found.authorities.length} scannedTx=${found.scannedSignatures} rateLimitHits=${found.rateLimitHits} failedTx=${found.failedTransactions} took=${secs}s`,
);
console.log(`sampled range ${new Date(found.fromMs).toISOString()} .. ${new Date(found.toMs).toISOString()}`);

const t1 = Date.now();
const counts: { authority: string; fills: number }[] = [];
for (const authority of found.authorities) {
  const ts = Date.now();
  const fills = await getTraderFills(authority, Date.now() - 14 * DAY, { maxPages: 30 });
  console.error(`  fills ${authority.slice(0, 6)} n=${fills.length} ${Date.now() - ts}ms`);
  counts.push({ authority, fills: fills.length });
}
counts.sort((a, b) => b.fills - a.fills);
console.log(`fetched 14d fills for ${counts.length} traders in ${((Date.now() - t1) / 1000).toFixed(1)}s`);
console.log("with >=1 fill:", counts.filter((c) => c.fills > 0).length);
for (const c of counts.slice(0, 5)) console.log(`  ${c.authority} fills14d=${c.fills}`);
