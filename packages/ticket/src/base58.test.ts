import { describe, expect, it } from "vitest";
import { decodeBase58, encodeBase58, isPublicKey, isSignature } from "./base58.js";

describe("base58", () => {
  it("round-trips, keeping leading zero bytes as '1'", () => {
    const bytes = new Uint8Array([0, 0, 1, 2, 255, 128]);
    const text = encodeBase58(bytes);
    expect(text.startsWith("11")).toBe(true);
    expect(decodeBase58(text)).toEqual(bytes);
  });
  it("matches known Solana keys", () => {
    expect(encodeBase58(new Uint8Array(32))).toBe("11111111111111111111111111111111");
    const token = decodeBase58("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    expect(token?.length).toBe(32);
  });
  it("rejects characters outside the alphabet", () => {
    expect(decodeBase58("0OIl")).toBeNull();
  });
});

describe("isPublicKey", () => {
  it("accepts canonical 32-byte keys", () => {
    expect(isPublicKey("BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9")).toBe(true);
    expect(isPublicKey("11111111111111111111111111111111")).toBe(true);
  });
  it("rejects wrong length, bad characters, non-canonical spellings and non-strings", () => {
    expect(isPublicKey("BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg")).toBe(false); // too short
    expect(isPublicKey("BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9m")).toBe(false);
    expect(isPublicKey("0fM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9")).toBe(false);
    expect(isPublicKey(" BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9")).toBe(false);
    // 33 bytes with a leading zero decode to the wrong size even though the tail is a valid key.
    expect(isPublicKey("1BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9")).toBe(false);
    expect(isPublicKey("")).toBe(false);
    expect(isPublicKey(42)).toBe(false);
    expect(isPublicKey("1".repeat(10_000))).toBe(false);
  });
});

describe("isSignature", () => {
  it("accepts 64-byte base58 and rejects keys", () => {
    const sig = encodeBase58(new Uint8Array(64).fill(7));
    expect(isSignature(sig)).toBe(true);
    expect(isSignature("BfM8RnuY8ZfCCnhUf6UR1F4BLU2fTVg5vgx7PirCGyu9")).toBe(false);
  });
});
