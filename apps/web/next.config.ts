import type { NextConfig } from "next";

const config: NextConfig = {
  agentRules: false,
  experimental: { agentUpgrade: false },
  // The recorder reads fixture files relative to its own location; load it from node_modules as-is.
  serverExternalPackages: ["@edge-desk/recorder"],
};

export default config;
