// AuthKit token verification with a local RSA key pair and JWKS: no network.
import { OAuthError } from "@modelcontextprotocol/server";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createAuthKitVerifier,
  fetchAuthServerMetadata,
  metadataUrl,
  startMetadataSource,
  userIdOf,
} from "./auth.js";

const ISSUER = "https://auth.example.test";
const RESOURCE = new URL("https://mcp.example.test/mcp");

let privateKey: CryptoKey;
let otherKey: CryptoKey;
let jwk: JWK;
beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  otherKey = (await generateKeyPair("RS256")).privateKey;
});

const verifier = () =>
  createAuthKitVerifier({ issuer: ISSUER, resource: RESOURCE, keys: createLocalJWKSet({ keys: [jwk] }) });

async function token(
  over: {
    claims?: Record<string, unknown>;
    typ?: string;
    key?: CryptoKey;
    exp?: number;
    noExp?: boolean;
  } = {},
) {
  const nowSec = Math.floor(Date.now() / 1000);
  // Claim overrides win over the defaults (iss, aud, sub included).
  let jwt = new SignJWT({
    iss: ISSUER,
    sub: "user_01TEST",
    aud: RESOURCE.href,
    sid: "s",
    client_id: "client_1",
    scope: "openid profile",
    ...over.claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "k1", ...(over.typ === undefined ? {} : { typ: over.typ }) })
    .setIssuedAt(nowSec);
  if (!over.noExp) jwt = jwt.setExpirationTime(over.exp ?? nowSec + 300);
  return jwt.sign(over.key ?? privateKey);
}

const rejects = async (t: string) => {
  const err = await verifier()
    .verifyAccessToken(t)
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(OAuthError);
  expect((err as OAuthError).code).toBe("invalid_token");
  // Never echo the token.
  expect((err as Error).message).not.toContain(t);
};

describe("AuthKit verifier", () => {
  it("maps a valid token to AuthInfo with the sub as the only identity", async () => {
    const t = await token({ typ: "at+jwt" });
    const info = await verifier().verifyAccessToken(t);
    expect(info.clientId).toBe("client_1");
    expect(info.scopes).toEqual(["openid", "profile"]);
    expect(info.expiresAt).toBeGreaterThan(Date.now() / 1000);
    expect(info.resource?.href).toBe(RESOURCE.href);
    expect(info.extra).toEqual({ userId: "user_01TEST" });
    expect(userIdOf(info)).toBe("user_01TEST");
  });

  it("accepts aud arrays containing the resource and falls back to azp for clientId", async () => {
    const t = await token({ claims: { aud: ["other", RESOURCE.href], client_id: undefined, azp: "azp_1" } });
    const info = await verifier().verifyAccessToken(t);
    expect(info.clientId).toBe("azp_1");
  });

  it("rejects wrong audience, issuer, key, alg, typ, expired and exp-less tokens", async () => {
    await rejects(await token({ claims: { aud: "https://other.example.test/mcp" } }));
    await rejects(await token({ claims: { iss: "https://evil.example.test" } }));
    await rejects(await token({ key: otherKey }));
    await rejects(await token({ typ: "JWT" }));
    await rejects(await token({ exp: Math.floor(Date.now() / 1000) - 60 }));
    await rejects(await token({ noExp: true }));
    await rejects(await token({ claims: { sub: undefined } }));
    await rejects("not-a-jwt");
    const hs = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(ISSUER)
      .setSubject("u")
      .setAudience(RESOURCE.href)
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode("x".repeat(32)));
    await rejects(hs);
  });
});

const metaDoc = (over: Record<string, unknown> = {}) => ({
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/oauth2/authorize`,
  token_endpoint: `${ISSUER}/oauth2/token`,
  jwks_uri: `${ISSUER}/oauth2/jwks`,
  response_types_supported: ["code"],
  ...over,
});
const fakeFetch =
  (body: () => unknown, status = 200): typeof fetch =>
  async (url) => {
    expect(String(url)).toBe(metadataUrl(ISSUER));
    return new Response(JSON.stringify(body()), { status, headers: { "content-type": "application/json" } });
  };

describe("AuthKit metadata", () => {
  it("fetches and checks the issuer", async () => {
    const m = await fetchAuthServerMetadata(
      ISSUER,
      fakeFetch(() => metaDoc()),
    );
    expect(m.jwks_uri).toBe(`${ISSUER}/oauth2/jwks`);
    await expect(
      fetchAuthServerMetadata(
        ISSUER,
        fakeFetch(() => metaDoc({ issuer: "https://evil.test" })),
      ),
    ).rejects.toThrow(/issuer differs/);
    await expect(
      fetchAuthServerMetadata(
        ISSUER,
        fakeFetch(() => metaDoc({ jwks_uri: 5 })),
      ),
    ).rejects.toThrow(/jwks_uri missing/);
    await expect(
      fetchAuthServerMetadata(
        ISSUER,
        fakeFetch(() => ({}), 500),
      ),
    ).rejects.toThrow(/HTTP 500/);
  });

  it("refreshes, keeping the last good document when a refresh fails", async () => {
    let doc: Record<string, unknown> = metaDoc();
    const errors: string[] = [];
    const src = await startMetadataSource(ISSUER, {
      fetchImpl: fakeFetch(() => doc),
      refreshMs: 10,
      onError: (m) => errors.push(m),
    });
    doc = metaDoc({ jwks_uri: `${ISSUER}/rotated` });
    await new Promise((r) => setTimeout(r, 40));
    expect(src.current().jwks_uri).toBe(`${ISSUER}/rotated`);
    doc = metaDoc({ issuer: "https://evil.test" });
    await new Promise((r) => setTimeout(r, 40));
    expect(src.current().jwks_uri).toBe(`${ISSUER}/rotated`);
    expect(errors.join(" ")).toMatch(/issuer differs/);
    src.stop();
  });

  it("refuses to start when the metadata cannot be fetched", async () => {
    await expect(
      startMetadataSource(ISSUER, {
        fetchImpl: async () => {
          throw new Error("offline");
        },
      }),
    ).rejects.toThrow(/offline/);
  });
});
