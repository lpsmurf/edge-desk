import { encodeBase58, isPublicKey, isSignature } from "@edge-desk/ticket";
import type { Wallet, WalletAccount } from "@wallet-standard/base";

/**
 * Wallet Standard access for the browser (spec 004, FR-002): discovery, connect, chain check and
 * `solana:signAndSendTransaction`. The wallet signs and sends; this code never sees a key. No
 * @solana/wallet-adapter (it pins web3.js 1.x, which cannot serialize newer transactions).
 *
 * Fallback (`solana:signTransaction` + a server broadcast route) is not implemented: Solflare
 * supports signAndSendTransaction, and wallets without it are listed as unsupported.
 */

export const SOLANA_MAINNET = "solana:mainnet";
export const CONNECT = "standard:connect";
export const DISCONNECT = "standard:disconnect";
export const EVENTS = "standard:events";
export const SIGN_AND_SEND = "solana:signAndSendTransaction";
export const SIGN_MESSAGE = "solana:signMessage";

/** The slice of `solana:signMessage` we use. Some wallets also return the `signedMessage`. */
export interface SignMessageFeature {
  version: string;
  signMessage(
    ...inputs: { account: WalletAccount; message: Uint8Array }[]
  ): Promise<readonly { signedMessage: Uint8Array; signature: Uint8Array }[]>;
}

/** The slice of `solana:signAndSendTransaction` we use (types kept local; no extra dependency). */
export interface SignAndSendFeature {
  version: string;
  supportedTransactionVersions?: ReadonlySet<"legacy" | 0> | ReadonlyArray<"legacy" | 0>;
  signAndSendTransaction(
    ...inputs: {
      account: WalletAccount;
      chain: string;
      transaction: Uint8Array;
      options?: { commitment?: "processed" | "confirmed" | "finalized"; skipPreflight?: boolean };
    }[]
  ): Promise<readonly { signature: Uint8Array }[]>;
}

interface ConnectFeature {
  connect(input?: { silent?: boolean }): Promise<{ accounts: readonly WalletAccount[] }>;
}
interface DisconnectFeature {
  disconnect(): Promise<void>;
}

export type WalletErrorCode =
  | "no-wallet"
  | "unsupported-wallet"
  | "wrong-network"
  | "no-account"
  | "account-mismatch"
  | "rejected"
  | "wallet-error";

export const WALLET_ERROR_MESSAGES: Record<WalletErrorCode, string> = {
  "no-wallet": "No Solana wallet found. Install Solflare and reload.",
  "unsupported-wallet": "This wallet cannot sign and send Solana transactions.",
  "wrong-network": "The wallet is not on Solana mainnet. Switch it to mainnet and reconnect.",
  "no-account": "The wallet returned no account.",
  "account-mismatch": "The ticket was built for a different account; build it again.",
  rejected: "Rejected in the wallet; nothing was sent.",
  "wallet-error": "The wallet could not sign or send the transaction.",
};

export class WalletError extends Error {
  readonly code: WalletErrorCode;
  constructor(code: WalletErrorCode) {
    super(WALLET_ERROR_MESSAGES[code]);
    this.name = "WalletError";
    this.code = code;
  }
}

const feature = <T>(wallet: Wallet, name: string): T | undefined =>
  (wallet.features as Record<string, unknown>)[name] as T | undefined;

export const isSolflare = (wallet: Pick<Wallet, "name">): boolean => /solflare/i.test(wallet.name);

export interface WalletSupport {
  mainnet: boolean;
  connect: boolean;
  signAndSend: boolean;
  /** Can sign a v0 transaction (true when the wallet does not say). */
  v0: boolean;
}

export function walletSupport(wallet: Wallet): WalletSupport {
  const sas = feature<SignAndSendFeature>(wallet, SIGN_AND_SEND);
  const versions = sas?.supportedTransactionVersions;
  const v0 =
    !versions || (versions instanceof Set ? versions.has(0) : (versions as readonly unknown[]).includes(0));
  return {
    mainnet: wallet.chains.includes(SOLANA_MAINNET),
    connect: typeof feature<ConnectFeature>(wallet, CONNECT)?.connect === "function",
    signAndSend: typeof sas?.signAndSendTransaction === "function",
    v0,
  };
}

export const isUsableWallet = (wallet: Wallet): boolean => {
  const s = walletSupport(wallet);
  return s.mainnet && s.connect && s.signAndSend && s.v0;
};

/** Solana wallets, Solflare first, then usable ones, then by name. */
export function sortWallets(wallets: readonly Wallet[]): Wallet[] {
  return wallets
    .filter((w) => w.chains.some((c) => c.startsWith("solana:")))
    .sort(
      (a, b) =>
        Number(isSolflare(b)) - Number(isSolflare(a)) ||
        Number(isUsableWallet(b)) - Number(isUsableWallet(a)) ||
        a.name.localeCompare(b.name),
    );
}

/** The mainnet account to trade with, or a typed error. */
export function pickAccount(accounts: readonly WalletAccount[]): WalletAccount {
  if (accounts.length === 0) throw new WalletError("no-account");
  const account = accounts.find((a) => a.chains.includes(SOLANA_MAINNET));
  if (!account) throw new WalletError("wrong-network");
  if (!isPublicKey(account.address)) throw new WalletError("no-account");
  return account;
}

export async function connectWallet(
  wallet: Wallet,
  options: { silent?: boolean } = {},
): Promise<WalletAccount> {
  const s = walletSupport(wallet);
  if (!s.connect || !s.signAndSend || !s.v0) throw new WalletError("unsupported-wallet");
  if (!s.mainnet) throw new WalletError("wrong-network");
  let accounts: readonly WalletAccount[];
  try {
    accounts = (await feature<ConnectFeature>(wallet, CONNECT)?.connect(options))?.accounts ?? [];
  } catch (err) {
    throw new WalletError(isRejection(err) ? "rejected" : "wallet-error");
  }
  return pickAccount(accounts);
}

export async function disconnectWallet(wallet: Wallet): Promise<void> {
  await feature<DisconnectFeature>(wallet, DISCONNECT)
    ?.disconnect()
    .catch(() => undefined);
}

/** Heuristic for "the user said no": EIP-1193-style 4001 or a reject/cancel message. */
export function isRejection(err: unknown): boolean {
  const e = err as { code?: unknown; name?: unknown; message?: unknown } | null;
  if (!e) return false;
  if (e.code === 4001) return true;
  return /reject|denied|declined|cancel/i.test(`${String(e.name ?? "")} ${String(e.message ?? "")}`);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Ask the wallet to sign and send `txBase64` on mainnet; returns the base58 signature. Refuses
 * when the ticket was built for another account. A user rejection is a WalletError "rejected".
 */
export async function signAndSend(
  wallet: Wallet,
  account: WalletAccount,
  txBase64: string,
  expectedFeePayer: string,
): Promise<string> {
  if (account.address !== expectedFeePayer) throw new WalletError("account-mismatch");
  if (!account.chains.includes(SOLANA_MAINNET)) throw new WalletError("wrong-network");
  const sas = feature<SignAndSendFeature>(wallet, SIGN_AND_SEND);
  if (!sas || typeof sas.signAndSendTransaction !== "function") throw new WalletError("unsupported-wallet");
  let out: readonly { signature: Uint8Array }[];
  try {
    out = await sas.signAndSendTransaction({
      account,
      chain: SOLANA_MAINNET,
      transaction: base64ToBytes(txBase64),
      options: { commitment: "confirmed" },
    });
  } catch (err) {
    throw new WalletError(isRejection(err) ? "rejected" : "wallet-error");
  }
  const sig = out[0]?.signature;
  const text = sig ? encodeBase58(sig) : "";
  if (!isSignature(text)) throw new WalletError("wallet-error");
  return text;
}

export const canSignMessage = (wallet: Wallet): boolean =>
  typeof feature<SignMessageFeature>(wallet, SIGN_MESSAGE)?.signMessage === "function";

/**
 * Ask the wallet to sign a plain message (no transaction, no funds). Throws WalletError
 * "unsupported-wallet" without the feature, "rejected" on user rejection, else "wallet-error".
 */
export async function signMessage(
  wallet: Wallet,
  account: WalletAccount,
  message: Uint8Array,
): Promise<{ signature: Uint8Array; signedMessage?: Uint8Array }> {
  const f = feature<SignMessageFeature>(wallet, SIGN_MESSAGE);
  if (!f || typeof f.signMessage !== "function") throw new WalletError("unsupported-wallet");
  let out: Awaited<ReturnType<SignMessageFeature["signMessage"]>>;
  try {
    out = await f.signMessage({ account, message });
  } catch (err) {
    throw new WalletError(isRejection(err) ? "rejected" : "wallet-error");
  }
  const first = out[0];
  if (!first?.signature) throw new WalletError("wallet-error");
  return { signature: first.signature, signedMessage: first.signedMessage };
}

export const shortAddress = (address: string): string =>
  address.length > 10 ? `${address.slice(0, 4)}…${address.slice(-4)}` : address;
