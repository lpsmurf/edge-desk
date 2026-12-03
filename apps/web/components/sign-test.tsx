"use client";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { useState } from "react";
import {
  buildTestMessage,
  randomNonce,
  shortSignature,
  signatureText,
  type VerifyResult,
  verifySignature,
} from "@/lib/sign-message";
import { canSignMessage, isSolflare, signMessage, WalletError } from "@/lib/wallet";

interface Result {
  message: string;
  signature: string;
  verify: VerifyResult;
  at: string;
}

/** Header "Test signature": the wallet signs a plain message; verified in the browser, never sent anywhere. */
export function SignTest({ wallet, account }: { wallet: Wallet; account: WalletAccount }) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [copied, setCopied] = useState(false);
  const name = isSolflare(wallet) ? "Solflare" : wallet.name;

  async function run() {
    setOpen(true);
    setResult(null);
    setError(null);
    if (!canSignMessage(wallet)) {
      setError("This wallet can't sign messages.");
      return;
    }
    setBusy(true);
    try {
      const message = buildTestMessage({
        host: window.location.host,
        address: account.address,
        issued: new Date(),
        nonce: randomNonce(),
      });
      const bytes = new TextEncoder().encode(message);
      const out = await signMessage(wallet, account, bytes);
      const verify = await verifySignature(
        new Uint8Array(account.publicKey),
        bytes,
        out.signature,
        out.signedMessage,
      );
      setResult({ message, signature: signatureText(out.signature), verify, at: new Date().toISOString() });
    } catch (err) {
      const code = err instanceof WalletError ? err.code : "wallet-error";
      setError(
        code === "rejected"
          ? `You cancelled in ${name}.`
          : code === "unsupported-wallet"
            ? "This wallet can't sign messages."
            : `${name} could not sign the message.`,
      );
    } finally {
      setBusy(false);
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable; ignore */
    }
  }

  const btn = "rounded border border-line px-2.5 py-1 text-xs hover:text-ink";
  return (
    <div className="relative">
      <button type="button" disabled={busy} onClick={() => void run()} className={`${btn} text-dim`}>
        {busy ? "Waiting for wallet…" : "Test signature"}
      </button>
      {open && (error || result) && (
        <div className="absolute right-0 z-20 mt-1 w-80 rounded border border-line bg-bg p-3 text-xs shadow-lg">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-dim">Signature test (nothing is sent)</span>
            <button type="button" onClick={() => setOpen(false)} className="text-dim hover:text-ink">
              Close
            </button>
          </div>
          {error && (
            <p role="alert" className="text-loss">
              {error}
            </p>
          )}
          {result && (
            <div className="flex flex-col gap-2">
              <pre className="whitespace-pre-wrap break-words text-dim">{result.message}</pre>
              <div className="flex items-center gap-2">
                <span className="num break-all" title={result.signature}>
                  {shortSignature(result.signature)}
                </span>
                <button
                  type="button"
                  onClick={() => void copy(result.signature)}
                  className={`${btn} text-dim`}
                >
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
              <p
                className={
                  result.verify === "verified"
                    ? "text-accent"
                    : result.verify === "failed"
                      ? "text-loss"
                      : "text-dim"
                }
              >
                {result.verify === "verified"
                  ? "Verified ✓"
                  : result.verify === "failed"
                    ? "Failed ✗"
                    : "Signature received, could not verify in this browser."}
              </p>
              <p className="text-dim">{result.at}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
