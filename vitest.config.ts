import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/src/**/*.test.ts",
      "services/*/src/**/*.test.ts",
      "apps/mcp/src/**/*.test.ts",
      "apps/web/lib/**/*.test.ts",
    ],
  },
});
