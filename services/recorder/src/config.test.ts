import { describe, expect, it } from "vitest";
import { ConfigError, protocolFeeFromEnv } from "./config.js";

describe("protocolFeeFromEnv", () => {
  it("is undefined when unset or empty", () => {
    expect(protocolFeeFromEnv({})).toBeUndefined();
    expect(protocolFeeFromEnv({ WORLD_PROTOCOL_FEE: "  " })).toBeUndefined();
  });
  it("parses valid values including 0 and the bound", () => {
    expect(protocolFeeFromEnv({ WORLD_PROTOCOL_FEE: "0" })).toBe(0);
    expect(protocolFeeFromEnv({ WORLD_PROTOCOL_FEE: "0.01" })).toBe(0.01);
    expect(protocolFeeFromEnv({ WORLD_PROTOCOL_FEE: "1" })).toBe(1);
  });
  it("throws a ConfigError for invalid values", () => {
    for (const v of ["abc", "-0.1", "1.5", "Infinity", "NaN"]) {
      expect(() => protocolFeeFromEnv({ WORLD_PROTOCOL_FEE: v })).toThrow(ConfigError);
    }
  });
});
