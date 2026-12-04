"use client";
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  connectWallet,
  disconnectWallet,
  EVENTS,
  isSolflare,
  isUsableWallet,
  pickAccount,
  signAndSend as sendWithWallet,
  shortAddress,
  sortWallets,
  WalletError,
} from "@/lib/wallet";
import { SignTest } from "./sign-test";

interface WalletState {
  wallets: Wallet[];
  wallet: Wallet | null;
  account: WalletAccount | null;
  error: string | null;
  connecting: boolean;
  connect: (wallet?: Wallet) => Promise<void>;
  disconnect: () => Promise<void>;
  /** Sign and send on mainnet in the connected wallet; returns the signature. */
  signAndSend: (txBase64: string, expectedFeePayer: string) => Promise<string>;
}

const Ctx = createContext<WalletState | null>(null);

export function useWallet(): WalletState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useWallet outside WalletProvider");
  return v;
}

const message = (err: unknown) =>
  err instanceof WalletError ? err.message : "The wallet could not connect.";

export function WalletProvider({ children }: { children: ReactNode }) {
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [account, setAccount] = useState<WalletAccount | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);

  // Discovery: wallets register now or later; keep the list current.
  useEffect(() => {
    const api = getWallets();
    const refresh = () => setWallets(sortWallets(api.get()));
    refresh();
    const offs = [api.on("register", refresh), api.on("unregister", refresh)];
    return () => {
      for (const off of offs) off();
    };
  }, []);

  // Follow account / chain changes in the connected wallet.
  useEffect(() => {
    if (!wallet) return;
    const events = (wallet.features as Record<string, unknown>)[EVENTS] as
      | { on: (e: "change", l: (p: { accounts?: readonly WalletAccount[] }) => void) => () => void }
      | undefined;
    return events?.on("change", ({ accounts }) => {
      if (!accounts) return;
      try {
        setAccount(pickAccount(accounts));
        setError(null);
      } catch (err) {
        setAccount(null);
        setError(message(err));
      }
    });
  }, [wallet]);

  const connect = useCallback(
    async (target?: Wallet) => {
      const w = target ?? wallets.find(isUsableWallet) ?? null;
      if (!w) {
        setError(new WalletError("no-wallet").message);
        return;
      }
      setConnecting(true);
      setError(null);
      try {
        const a = await connectWallet(w);
        setWallet(w);
        setAccount(a);
      } catch (err) {
        setError(message(err));
      } finally {
        setConnecting(false);
      }
    },
    [wallets],
  );

  const disconnect = useCallback(async () => {
    if (wallet) await disconnectWallet(wallet);
    setWallet(null);
    setAccount(null);
  }, [wallet]);

  const signAndSend = useCallback(
    async (txBase64: string, expectedFeePayer: string) => {
      if (!wallet || !account) throw new WalletError("no-account");
      return sendWithWallet(wallet, account, txBase64, expectedFeePayer);
    },
    [wallet, account],
  );

  const value = useMemo(
    () => ({ wallets, wallet, account, error, connecting, connect, disconnect, signAndSend }),
    [wallets, wallet, account, error, connecting, connect, disconnect, signAndSend],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Header control: connect (Solflare first), short address, disconnect. */
export function WalletButton() {
  const { wallets, wallet, account, error, connecting, connect, disconnect } = useWallet();
  const usable = wallets.filter(isUsableWallet);
  const btn = "rounded border border-line px-2.5 py-1 text-xs hover:text-ink";

  if (account && wallet) {
    return (
      <div className="flex items-center gap-2 text-xs">
        <span className="text-dim">{wallet.name}</span>
        <span className="num rounded bg-line/40 px-1.5 py-0.5 text-ink" title={account.address}>
          {shortAddress(account.address)}
        </span>
        <SignTest wallet={wallet} account={account} />
        <button type="button" onClick={() => void disconnect()} className={`${btn} text-dim`}>
          Disconnect
        </button>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap items-center justify-end gap-1">
        {usable.length === 0 ? (
          <a
            href="https://solflare.com/download"
            target="_blank"
            rel="noreferrer"
            className={`${btn} text-dim`}
          >
            Install Solflare
          </a>
        ) : (
          usable.map((w) => (
            <button
              key={w.name}
              type="button"
              disabled={connecting}
              onClick={() => void connect(w)}
              className={`${btn} ${isSolflare(w) ? "border-accent text-ink" : "text-dim"}`}
            >
              {connecting ? "Connecting…" : `Connect ${w.name}`}
            </button>
          ))
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-loss">
          {error}
        </p>
      )}
    </div>
  );
}
