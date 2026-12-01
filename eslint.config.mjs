import { dirname } from "path";
import { fileURLToPath } from "url";
import { FlatCompat } from "@eslint/eslintrc";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const compat = new FlatCompat({
  baseDirectory: __dirname,
});

const eslintConfig = [
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    ignores: ["data/**", ".next/**", "out/**", "tests/**", "next-env.d.ts"],
  },
  {
    files: ["desktop/**/*.cjs"],
    languageOptions: {
      sourceType: "commonjs",
      globals: {
        AbortSignal: "readonly", Buffer: "readonly", Headers: "readonly",
        URL: "readonly", clearTimeout: "readonly", console: "readonly",
        fetch: "readonly", process: "readonly", setTimeout: "readonly",
      },
    },
    rules: {
      // Electron/NSIS loads these as CommonJS. Keep Web import rules unchanged.
      "@typescript-eslint/no-require-imports": "off",
      "no-undef": "error",
      "no-unreachable": "error",
    },
  },
];

export default eslintConfig;
