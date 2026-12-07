import { describe, expect, it } from "vitest";
import { createWorldClient, WorldError } from "./client.js";

const SENTINEL = "AUDIT_SENTINEL_KEY";

describe("World client never echoes the API key", () => {
  it("refuses a malformed key without echoing it and without fetching", async () => {
    let calls = 0;
    const client = createWorldClient({
      apiKey: `${SENTINEL}\nACCIDENTAL_SUFFIX`,
      fetchImpl: (async () => {
        calls++;
        throw new Error("unreachable");
      }) as typeof fetch,
    });
    const err = await client.listActiveEvents("WXBTC60M").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorldError);
    expect((err as WorldError).kind).toBe("config");
    expect(String((err as Error).message)).not.toContain(SENTINEL);
    expect(calls).toBe(0);
  });

  it("replaces a raw fetch error (which can quote headers) with fixed text, and refuses redirects", async () => {
    let init: RequestInit | undefined;
    const client = createWorldClient({
      apiKey: SENTINEL,
      fetchImpl: (async (_url: string, i?: RequestInit) => {
        init = i;
        throw new TypeError(`Invalid header value: x-api-key ${SENTINEL}`);
      }) as typeof fetch,
    });
    const err = await client.listActiveEvents("WXBTC60M").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorldError);
    expect(String((err as Error).message)).not.toContain(SENTINEL);
    expect(init?.redirect).toBe("error");
  });
});
