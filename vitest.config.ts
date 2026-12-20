import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["spikes/**/*.test.ts"], testTimeout: 60_000 },
});
