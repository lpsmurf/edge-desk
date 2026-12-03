import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { describe, expect, it, vi } from "vitest";
import {
  connectWallet,
  disconnectWallet,
  isRejection,
  isUsableWallet,
  pickAccount,
  SOLANA_MAINNET,
  shortAddress,
  signAndSend,
  sortWallets,
  WalletError,
} from "./wallet";

const ADDRESS = "BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9";
const SIG = new Uint8Array(64).fill(9);

const account = (over: Partial<WalletAccount> = {}): WalletAccount => ({
  address: ADDRESS,
  publicKey: new Uint8Array(32),
  chains: [SOLANA_MAINNET, "solana:devnet"],
  features: [],
  ...over,
});

/** A fake Wallet Standard wallet; `features` entries can be overridden or removed (undefined). */
function fakeWallet(name: string, over: Record<string, unknown> = {}, chains = [SOLANA_MAINNET]) {
  const signAndSendTransaction = vi.fn(async (..._inputs: unknown[]) => [{ signature: SIG }]);
  const connect = vi.fn(async () => ({ accounts: [account()] }));
  const disconnect = vi.fn(async () => undefined);
  const features: Record<string, unknown> = {
    "standard:connect": { version: "1.0.0", connect },
    "standard:disconnect": { version: "1.0.0", disconnect },
    "solana:signAndSendTransaction": {
      version: "1.0.0",
      supportedTransactionVersions: new Set(["legacy", 0]),
      signAndSendTransaction,
    },
    ...over,
  };
  for (const k of Object.keys(features)) if (features[k] === undefined) delete features[k];
  const wallet = { version: "1.0.0", name, icon: "data:image/svg+xml,", chains, features, accounts: [] };
  return { wallet: wallet as unknown as Wallet, signAndSendTransaction, connect, disconnect };
}

describe("discovery", () => {
  it("puts Solflare first and drops non-Solana wallets", () => {
    const a = fakeWallet("Alpha").wallet;
    const s = fakeWallet("Solflare").wallet;
    const eth = fakeWallet("EthOnly", {}, ["eip155:1"]).wallet;
    expect(sortWallets([a, eth, s]).map((w) => w.name)).toEqual(["Solflare", "Alpha"]);
  });
  it("requires mainnet, connect, signAndSend and v0 support", () => {
    expect(isUsableWallet(fakeWallet("Solflare").wallet)).toBe(true);
    expect(isUsableWallet(fakeWallet("Dev", {}, ["solana:devnet"]).wallet)).toBe(false);
    expect(isUsableWallet(fakeWallet("NoSend", { "solana:signAndSendTransaction": undefined }).wallet)).toBe(
      false,
    );
    expect(
      isUsableWallet(
        fakeWallet("Legacy", {
          "solana:signAndSendTransaction": {
            version: "1.0.0",
            supportedTransactionVersions: ["legacy"],
            signAndSendTransaction: vi.fn(),
          },
        }).wallet,
      ),
    ).toBe(false);
  });
});

describe("connect", () => {
  it("returns the mainnet account", async () => {
    const f = fakeWallet("Solflare");
    expect((await connectWallet(f.wallet)).address).toBe(ADDRESS);
    expect(f.connect).toHaveBeenCalled();
  });
  it("refuses a wallet without mainnet, and accounts that are not on mainnet", async () => {
    await expect(connectWallet(fakeWallet("Dev", {}, ["solana:devnet"]).wallet)).rejects.toMatchObject({
      code: "wrong-network",
    });
    expect(() => pickAccount([account({ chains: ["solana:devnet"] })])).toThrow(
      expect.objectContaining({ code: "wrong-network" }),
    );
    expect(() => pickAccount([])).toThrow(expect.objectContaining({ code: "no-account" }));
    expect(() => pickAccount([account({ address: "bad" })])).toThrow(
      expect.objectContaining({ code: "no-account" }),
    );
  });
  it("maps a rejected connect", async () => {
    const f = fakeWallet("Solflare", {
      "standard:connect": {
        version: "1.0.0",
        connect: vi.fn(async () => {
          throw Object.assign(new Error("User rejected the request."), { code: 4001 });
        }),
      },
    });
    await expect(connectWallet(f.wallet)).rejects.toMatchObject({ code: "rejected" });
  });
  it("disconnects quietly", async () => {
    const f = fakeWallet("Solflare");
    await disconnectWallet(f.wallet);
    expect(f.disconnect).toHaveBeenCalled();
  });
});

describe("signAndSend", () => {
  it("sends the exact bytes on mainnet and returns a base58 signature", async () => {
    const f = fakeWallet("Solflare");
    const sig = await signAndSend(f.wallet, account(), "AQID", ADDRESS);
    expect(sig.length).toBeGreaterThan(80);
    const input = f.signAndSendTransaction.mock.calls[0]?.[0] as { chain: string; transaction: Uint8Array };
    expect(input.chain).toBe(SOLANA_MAINNET);
    expect([...input.transaction]).toEqual([1, 2, 3]);
  });
  it("refuses a ticket built for another account without prompting", async () => {
    const f = fakeWallet("Solflare");
    await expect(
      signAndSend(f.wallet, account(), "AQID", "11111111111111111111111111111111"),
    ).rejects.toMatchObject({
      code: "account-mismatch",
    });
    expect(f.signAndSendTransaction).not.toHaveBeenCalled();
  });
  it("maps a user rejection and other wallet failures", async () => {
    const rejecting = fakeWallet("Solflare", {
      "solana:signAndSendTransaction": {
        version: "1.0.0",
        signAndSendTransaction: vi.fn(async () => {
          throw new Error("Transaction rejected by user");
        }),
      },
    });
    await expect(signAndSend(rejecting.wallet, account(), "AQID", ADDRESS)).rejects.toMatchObject({
      code: "rejected",
    });
    const broken = fakeWallet("Solflare", {
      "solana:signAndSendTransaction": {
        version: "1.0.0",
        signAndSendTransaction: vi.fn(async () => [{ signature: new Uint8Array(3) }]),
      },
    });
    await expect(signAndSend(broken.wallet, account(), "AQID", ADDRESS)).rejects.toBeInstanceOf(WalletError);
  });
  it("refuses wallets without signAndSend and accounts off mainnet", async () => {
    const f = fakeWallet("Solflare", { "solana:signAndSendTransaction": undefined });
    await expect(signAndSend(f.wallet, account(), "AQID", ADDRESS)).rejects.toMatchObject({
      code: "unsupported-wallet",
    });
    await expect(
      signAndSend(fakeWallet("S").wallet, account({ chains: ["solana:devnet"] }), "AQID", ADDRESS),
    ).rejects.toMatchObject({ code: "wrong-network" });
  });
});

describe("helpers", () => {
  it("shortens addresses and spots rejections", () => {
    expect(shortAddress(ADDRESS)).toBe("BfM8…Gyu9");
    expect(isRejection({ code: 4001 })).toBe(true);
    expect(isRejection(new Error("network down"))).toBe(false);
    expect(isRejection(null)).toBe(false);
  });
});
