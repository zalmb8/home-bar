import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Tests that import a component need the automatic JSX runtime; set here so they do not depend on
  // the "jsx" value in tsconfig.json, which Next manages.
  oxc: { jsx: { runtime: "automatic" } },
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    passWithNoTests: true,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/**/*.integration.test.ts", "tests/**/*.e2e.spec.ts", "tests/media/heic-decode.test.ts"],
          environment: "node",
        },
      },
      {
        // Needs the HEVC decoder, so it runs only in the Docker `builder` image (VER-003 step 5).
        extends: true,
        test: {
          name: "heic",
          include: ["tests/media/heic-decode.test.ts"],
          environment: "node",
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["tests/**/*.integration.test.ts"],
          environment: "node",
          globalSetup: ["./tests/foundation/helpers/integration-global-setup.ts"],
          testTimeout: 30_000,
          hookTimeout: 60_000,
          fileParallelism: true,
          pool: "forks",
          maxWorkers: 6,
          // Vitest rejects projects in one group with different maxWorkers, so this one runs on its own.
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
