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
  it("uses EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT with the MCP bound, and refuses disagreeing settings", () => {
    expect(protocolFeeFromEnv({ EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0" })).toBe(0);
    expect(protocolFeeFromEnv({ EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0.1" })).toBe(0.1);
    // Same bound as the MCP World-order tools (0..0.1): 0.2 is refused, not silently "verified".
    expect(() => protocolFeeFromEnv({ EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0.2" })).toThrow(ConfigError);
    expect(() => protocolFeeFromEnv({ EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "x" })).toThrow(ConfigError);
    // Blank legacy falls back; equal values are fine; different values are refused.
    expect(
      protocolFeeFromEnv({ WORLD_PROTOCOL_FEE: " ", EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0.02" }),
    ).toBe(0.02);
    expect(protocolFeeFromEnv({ WORLD_PROTOCOL_FEE: "0", EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0" })).toBe(
      0,
    );
    expect(() =>
      protocolFeeFromEnv({ WORLD_PROTOCOL_FEE: "0.01", EDGE_WORLD_PROTOCOL_FEE_PER_CONTRACT: "0" }),
    ).toThrow(/disagree/);
  });
});
