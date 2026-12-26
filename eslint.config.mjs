import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({ baseDirectory: import.meta.dirname });

const config = [
  { ignores: [".next/**", "dist/**", "node_modules/**", "playwright-report/**", "test-results/**", "coverage/**", "next-env.d.ts"] },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    // A spec that takes `test` straight from Playwright silently skips the worker's server and database fixture.
    files: ["tests/**/*.e2e.spec.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@playwright/test",
              importNames: ["test", "default"],
              allowTypeImports: true,
              message: "Import `test` from tests/support/e2e-test.ts so the spec gets the worker's server and database.",
            },
          ],
        },
      ],
    },
  },
];

export default config;
