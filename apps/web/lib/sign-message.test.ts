import { generateKeyPairSync, sign } from "node:crypto";
import { decodeBase58 } from "@edge-desk/ticket";
import { describe, expect, it } from "vitest";
import {
  buildTestMessage,
  randomNonce,
  shortSignature,
  signatureText,
  verifySignature,
} from "./sign-message";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const pub = new Uint8Array(publicKey.export({ format: "der", type: "spki" }).subarray(-32));
const msg = new TextEncoder().encode(
  buildTestMessage({ host: "localhost:3000", address: "A", issued: new Date(0), nonce: "00ff00ff00ff00ff" }),
);
const sig = new Uint8Array(sign(null, Buffer.from(msg), privateKey));

describe("buildTestMessage", () => {
  it("is plain, human-readable and says it cannot move funds", () => {
    const text = new TextDecoder().decode(msg);
    expect(text.split("\n")).toEqual([
      "Edge Desk signature test",
      "Domain: localhost:3000",
      "Wallet: A",
      "Issued: 1970-01-01T00:00:00.000Z",
      "Nonce: 00ff00ff00ff00ff",
      "This signs a message only. It is not a transaction and cannot move funds.",
    ]);
  });
  it("nonce is 16 hex chars and differs", () => {
    expect(randomNonce()).toMatch(/^[0-9a-f]{16}$/);
    expect(randomNonce()).not.toBe(randomNonce());
  });
});

describe("verifySignature", () => {
  it("accepts a real signature", async () => {
    expect(await verifySignature(pub, msg, sig)).toBe("verified");
    expect(await verifySignature(pub, msg, sig, msg)).toBe("verified");
  });
  it("rejects a tampered message", async () => {
    const bad = msg.slice();
    bad[0] ^= 1;
    expect(await verifySignature(pub, bad, sig)).toBe("failed");
  });
  it("rejects a tampered signature", async () => {
    const bad = sig.slice();
    bad[5] ^= 1;
    expect(await verifySignature(pub, msg, bad)).toBe("failed");
  });
  it("rejects a signedMessage that differs from what we sent", async () => {
    const other = msg.slice();
    other[1] ^= 1;
    expect(await verifySignature(pub, msg, sig, other)).toBe("failed");
  });
  it("rejects wrong lengths", async () => {
    expect(await verifySignature(pub.slice(1), msg, sig)).toBe("failed");
    expect(await verifySignature(pub, msg, sig.slice(1))).toBe("failed");
  });
});

describe("base58 helpers", () => {
  it("round-trips and shortens", () => {
    const text = signatureText(sig);
    expect(decodeBase58(text)).toEqual(sig);
    expect(shortSignature(text)).toMatch(/^.{8}….{8}$/);
  });
});
