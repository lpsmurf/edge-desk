import { describe, expect, it } from "vitest";
import type { Handlers } from "./handlers.js";
import { createHandlerPool, lazyHandlers } from "./http.js";

/** A stand-in user: holds bytes once its slow call stores, and records disposal. */
function fakeUser() {
  const state = { bytes: 0, disposed: false };
  let finish: (() => void) | undefined;
  const h = {
    slow: () =>
      new Promise<string>((resolve) => {
        finish = () => {
          if (!state.disposed) state.bytes = 100;
          resolve(state.disposed ? "lost" : "stored");
        };
      }),
    fast: () => "ok",
    sweep: () => undefined,
    retainedBytes: () => state.bytes,
    dispose: () => {
      state.disposed = true;
      state.bytes = 0;
    },
  } as unknown as Handlers;
  return { h, state, finish: () => finish?.() };
}

describe("handler pool pinning", () => {
  it("the sweep never drops a user whose call is still running", async () => {
    const u = fakeUser();
    const pool = createHandlerPool(10, () => u.h);
    const proxy = lazyHandlers(() => pool.use("alice")) as unknown as { slow(): Promise<string> };
    const pending = proxy.slow();
    // Nothing stored yet (0 bytes) but the call is running: the sweep must keep it.
    pool.sweep(0);
    expect(u.state.disposed).toBe(false);
    expect(pool.size).toBe(1);
    u.finish();
    expect(await pending).toBe("stored");
    // Done and holding bytes: still kept. Once empty and idle, the sweep drops it.
    pool.sweep(0);
    expect(pool.size).toBe(1);
    u.state.bytes = 0;
    pool.sweep(0);
    expect(pool.size).toBe(0);
    expect(u.state.disposed).toBe(true);
  });

  it("eviction never drops a pinned user mid-call", async () => {
    const users = new Map<string, ReturnType<typeof fakeUser>>();
    let next = "";
    const pool = createHandlerPool(1, () => {
      const u = fakeUser();
      users.set(next, u);
      return u.h;
    });
    const call = (sub: string) => {
      next = sub;
      return lazyHandlers(() => pool.use(sub)) as unknown as { slow(): Promise<string>; fast(): string };
    };
    const pending = call("alice").slow();
    // Bob arrives while alice is mid-call: over the cap, but alice is pinned.
    expect(call("bob").fast()).toBe("ok");
    expect(users.get("alice")?.state.disposed).toBe(false);
    // Bob's call ended first, so the overflow is resolved by evicting idle bob, never pinned alice.
    expect(pool.size).toBe(1);
    expect(users.get("bob")?.state.disposed).toBe(true);
    users.get("alice")?.finish();
    expect(await pending).toBe("stored");
    expect(users.get("alice")?.state.disposed).toBe(false);
    expect(pool.size).toBe(1);
  });

  it("a call that throws synchronously still unpins", () => {
    const u = fakeUser();
    const pool = createHandlerPool(10, () => u.h);
    const proxy = lazyHandlers(() => pool.use("alice")) as unknown as { missing(): void };
    expect(() => proxy.missing()).toThrow("unknown handler");
    pool.sweep(0);
    expect(pool.size).toBe(0);
  });
});
