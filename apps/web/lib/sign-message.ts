import { encodeBase58 } from "@edge-desk/ticket";

/**
 * Signature test (pure parts): build a plain-text message, and verify an Ed25519 signature in the
 * browser with WebCrypto. Nothing here touches a key, the network or storage.
 */

export interface TestMessageInput {
  host: string;
  address: string;
  issued: Date;
  /** 16 hex characters. */
  nonce: string;
}

export function buildTestMessage({ host, address, issued, nonce }: TestMessageInput): string {
  return [
    "Edge Desk signature test",
    `Domain: ${host}`,
    `Wallet: ${address}`,
    `Issued: ${issued.toISOString()}`,
    `Nonce: ${nonce}`,
    "This signs a message only. It is not a transaction and cannot move funds.",
  ].join("\n");
}

export function randomNonce(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export type VerifyResult = "verified" | "failed" | "unsupported";

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const buf = (b: Uint8Array): ArrayBuffer => b.slice().buffer as ArrayBuffer;

/**
 * Verify `signature` over `message` for `publicKey`. When the wallet returned `signedMessage`, it
 * must equal what we sent. "unsupported" means this browser has no Ed25519 in WebCrypto.
 */
export async function verifySignature(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
  signedMessage?: Uint8Array,
): Promise<VerifyResult> {
  if (signedMessage && !bytesEqual(signedMessage, message)) return "failed";
  if (publicKey.length !== 32 || signature.length !== 64) return "failed";
  try {
    const key = await crypto.subtle.importKey("raw", buf(publicKey), { name: "Ed25519" }, false, ["verify"]);
    const ok = await crypto.subtle.verify({ name: "Ed25519" }, key, buf(signature), buf(message));
    return ok ? "verified" : "failed";
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    // Browsers without Ed25519 reject the algorithm (NotSupportedError / SyntaxError).
    if (name === "NotSupportedError" || name === "SyntaxError") return "unsupported";
    return "failed";
  }
}

export const signatureText = (signature: Uint8Array): string => encodeBase58(signature);

export const shortSignature = (text: string): string =>
  text.length > 16 ? `${text.slice(0, 8)}…${text.slice(-8)}` : text;
