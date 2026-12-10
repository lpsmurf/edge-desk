import type { NextConfig } from "next";

// frame-ancestors only: a script-src policy would need Next's inline bootstrap scripts allowed
// (nonces or 'unsafe-inline'), so a fuller CSP is left out rather than risk breaking the app.
const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
];

const config: NextConfig = {
  agentRules: false,
  experimental: { agentUpgrade: false },
  poweredByHeader: false,
  // The recorder reads fixture files relative to its own location; load it from node_modules as-is.
  serverExternalPackages: ["@edge-desk/recorder"],
  // The evidence routes read the committed World recordings at runtime; ship them with those routes.
  outputFileTracingIncludes: {
    "/api/world-calibration": ["../../services/recorder/fixtures/world-history/*.json"],
    "/api/world-mm-sim": ["../../services/recorder/fixtures/world-history/*.json"],
    "/api/crypto-vs-polymarket": ["../../services/recorder/fixtures/crypto-vs-polymarket/*.json"],
    "/api/leaderboard": ["../../services/recorder/fixtures/leaderboard/*.json"],
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default config;
