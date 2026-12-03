import { PHOENIX_PROGRAM } from "@edge-desk/ticket";
import { type Address, getAddressEncoder, getProgramDerivedAddress } from "@solana/addresses";

/**
 * The wallet's Phoenix trader account (PDA), derived in the browser so the order's trader account
 * is checked against our own derivation, not just the server's word. Seeds as in the Rise SDK's
 * getPhoenixTraderSubaccountAddress: ["trader", authority, traderPdaIndex, subaccountIndex], here
 * index 0 / subaccount 0. A test pins it to the SDK.
 */
export async function deriveTraderAccount(
  authority: string,
  programId: string = PHOENIX_PROGRAM,
): Promise<string> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: programId as Address,
    seeds: [
      "trader",
      getAddressEncoder().encode(authority as Address),
      new Uint8Array([0]),
      new Uint8Array([0]),
    ],
  });
  return pda;
}
