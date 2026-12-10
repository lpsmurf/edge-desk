// Account sign-in for the hosted server (spec 029 FR-013a/b/c). Edge Desk is only the OAuth resource
// server: WorkOS AuthKit issues the tokens; this file verifies them locally (jose, RS256, JWKS from the
// issuer's metadata) and turns them into the SDK's AuthInfo. The only identity kept is the token's sub.
// No token, header or claim other than sub ever leaves this file (errors are generic on purpose).
import {
  type AuthInfo,
  OAuthError,
  OAuthErrorCode,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";

/** RFC 8414 metadata fields Edge Desk relies on; the full document is served to clients as fetched. */
export interface AuthServerMetadata {
  issuer: string;
  jwks_uri: string;
  authorization_endpoint: string;
  token_endpoint: string;
  response_types_supported: string[];
  [k: string]: unknown;
}

export const METADATA_REFRESH_MS = 60 * 60_000;
const METADATA_TIMEOUT_MS = 10_000;
/** Allowed clock skew when checking exp/nbf/iat. */
export const CLOCK_TOLERANCE_SEC = 5;

export const metadataUrl = (issuer: string) =>
  `${issuer.replace(/\/+$/, "")}/.well-known/oauth-authorization-server`;

/**
 * Fetches and checks AuthKit's authorization server metadata: its issuer must equal the configured one
 * (exactly, ignoring a trailing slash) and it must name a JWKS. Throws otherwise: the server refuses to start.
 */
export async function fetchAuthServerMetadata(
  issuer: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AuthServerMetadata> {
  const res = await fetchImpl(metadataUrl(issuer), {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`AuthKit metadata: HTTP ${res.status}`);
  const raw = (await res.json()) as Record<string, unknown>;
  const norm = (s: unknown) => (typeof s === "string" ? s.replace(/\/+$/, "") : "");
  if (norm(raw.issuer) !== norm(issuer)) {
    throw new Error("AuthKit metadata: issuer differs from EDGE_AUTHKIT_ISSUER");
  }
  for (const k of ["jwks_uri", "authorization_endpoint", "token_endpoint"] as const) {
    if (typeof raw[k] !== "string") throw new Error(`AuthKit metadata: ${k} missing`);
    try {
      new URL(raw[k] as string);
    } catch {
      throw new Error(`AuthKit metadata: ${k} is not a URL`);
    }
  }
  if (!Array.isArray(raw.response_types_supported)) raw.response_types_supported = ["code"];
  return raw as AuthServerMetadata;
}

export interface MetadataSource {
  current(): AuthServerMetadata;
  stop(): void;
}

/**
 * Fetches the metadata now (throws when it cannot: refuse to start) and refreshes it every hour. A failed
 * or mismatching refresh keeps the last good document and is reported through onError.
 */
export async function startMetadataSource(
  issuer: string,
  opts: { fetchImpl?: typeof fetch; refreshMs?: number; onError?: (message: string) => void } = {},
): Promise<MetadataSource> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let doc = await fetchAuthServerMetadata(issuer, fetchImpl);
  const timer = setInterval(() => {
    fetchAuthServerMetadata(issuer, fetchImpl).then(
      (d) => {
        doc = d;
      },
      (err: unknown) => opts.onError?.(err instanceof Error ? err.message : String(err)),
    );
  }, opts.refreshMs ?? METADATA_REFRESH_MS);
  timer.unref();
  return { current: () => doc, stop: () => clearInterval(timer) };
}

const invalid = () => new OAuthError(OAuthErrorCode.InvalidToken, "invalid or expired access token");

/** typ header: absent, or an access-token JWT (RFC 9068: "at+jwt", also "application/at+jwt"). */
const typOk = (typ: unknown) =>
  typ === undefined || (typeof typ === "string" && /^(application\/)?at\+jwt$/i.test(typ));

/**
 * Verifies AuthKit access tokens: RS256 only, iss = issuer, aud contains the resource URL, exp required,
 * sub required, typ at+jwt when present. `keys` is the JWKS (createRemoteJWKSet in production, a local set
 * in tests). Any failure throws OAuthError(InvalidToken) with a fixed message.
 */
export function createAuthKitVerifier(opts: {
  issuer: string;
  resource: URL;
  keys: JWTVerifyGetKey;
  /** Seconds since epoch; tests pin it. */
  currentDate?: () => Date;
}): OAuthTokenVerifier {
  const resourceHref = opts.resource.href;
  const audiences = [...new Set([resourceHref, resourceHref.replace(/\/$/, "")])];
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
      let header: Awaited<ReturnType<typeof jwtVerify>>["protectedHeader"];
      try {
        ({ payload, protectedHeader: header } = await jwtVerify(token, opts.keys, {
          algorithms: ["RS256"],
          issuer: [opts.issuer, `${opts.issuer}/`],
          audience: audiences,
          requiredClaims: ["exp", "sub"],
          clockTolerance: CLOCK_TOLERANCE_SEC,
          ...(opts.currentDate === undefined ? {} : { currentDate: opts.currentDate() }),
        }));
      } catch {
        throw invalid();
      }
      if (!typOk(header.typ)) throw invalid();
      const sub = payload.sub;
      const exp = payload.exp;
      if (typeof sub !== "string" || sub === "" || sub.length > 256 || typeof exp !== "number")
        throw invalid();
      const clientId =
        typeof payload.client_id === "string"
          ? payload.client_id
          : typeof payload.azp === "string"
            ? payload.azp
            : "";
      const scopes =
        typeof payload.scope === "string" ? payload.scope.split(" ").filter((s) => s !== "") : [];
      return {
        token,
        clientId,
        scopes,
        expiresAt: exp,
        // The matched audience entry: requireBearerAuth compares it with expectedResource.
        resource: opts.resource,
        extra: { userId: sub },
      };
    },
  };
}

/** The production key set: AuthKit's JWKS URL from its metadata, cached and rotated by jose. */
export const remoteKeys = (jwksUri: string): JWTVerifyGetKey => createRemoteJWKSet(new URL(jwksUri));

/** The verified user ID (sub) an AuthInfo carries, or null. */
export function userIdOf(auth: AuthInfo | undefined): string | null {
  const id = auth?.extra?.userId;
  return typeof id === "string" && id !== "" ? id : null;
}
