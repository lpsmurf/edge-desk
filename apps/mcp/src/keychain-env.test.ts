import { describe, expect, it } from "vitest";
import { loadKeychainSecrets } from "./keychain-env.js";

const SECRETS = { EDGE_KC_TEST: "svc-test" };

describe("loadKeychainSecrets", () => {
  it("sets an unset variable from the Keychain and returns only its name", () => {
    const env: NodeJS.ProcessEnv = {};
    const set = loadKeychainSecrets(env, (s) => (s === "svc-test" ? "secret-value" : undefined), SECRETS);
    expect(set).toEqual(["EDGE_KC_TEST"]);
    expect(env.EDGE_KC_TEST).toBe("secret-value");
    expect(JSON.stringify(set)).not.toContain("secret-value");
  });

  it("never overrides a value already set in the environment", () => {
    const env: NodeJS.ProcessEnv = { EDGE_KC_TEST: "from-env" };
    let asked = false;
    const set = loadKeychainSecrets(
      env,
      () => {
        asked = true;
        return "from-keychain";
      },
      SECRETS,
    );
    expect(set).toEqual([]);
    expect(asked).toBe(false);
    expect(env.EDGE_KC_TEST).toBe("from-env");
  });

  it("fills an empty value, and leaves it unset when the Keychain has nothing", () => {
    const env: NodeJS.ProcessEnv = { EDGE_KC_TEST: "" };
    expect(loadKeychainSecrets(env, () => undefined, SECRETS)).toEqual([]);
    expect(env.EDGE_KC_TEST).toBe("");
    expect(loadKeychainSecrets(env, () => "k", SECRETS)).toEqual(["EDGE_KC_TEST"]);
    expect(env.EDGE_KC_TEST).toBe("k");
  });
});
