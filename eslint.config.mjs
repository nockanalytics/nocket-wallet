import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**", "public/nocket/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    files: ["src/**/*.ts", "src/**/*.tsx"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "separate-type-imports" },
      ],
    },
  },
  {
    // Pure Domain Boundary Law: zero DOM, Chrome APIs, network I/O, WASM, or wall-clock reads.
    files: ["src/kernel/**/*.{ts,tsx}", "src/tx/selection.ts"],
    ignores: ["src/kernel/**/*.test.ts", "src/kernel/**/*.test.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "@nockbox/iris-sdk", message: "Kernel must not depend on WASM/SDK." },
            { name: "@nockbox/iris-sdk/wasm", message: "Kernel must not depend on WASM/SDK." },
            { name: "@nockbox/iris-wasm", message: "Kernel must not depend on WASM/SDK." },
            { name: "react", message: "Kernel must not import React." },
            { name: "react-dom", message: "Kernel must not import React DOM." },
            { name: "chrome", message: "Kernel must not import Chrome APIs." },
          ],
          patterns: [
            { group: ["node:*"], message: "Kernel must not import Node built-ins." },
            { group: ["../vault*", "../vault/**"], message: "Kernel must not import vault vane." },
            { group: ["../tx*", "../tx/**"], message: "Kernel must not import tx vane." },
            { group: ["../ui*", "../ui/**"], message: "Kernel must not import UI layer." },
            { group: ["../background*", "../background/**"], message: "Kernel must not import background vane." },
            { group: ["../offscreen*", "../offscreen/**"], message: "Kernel must not import offscreen vane." },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        "window",
        "document",
        "chrome",
        "fetch",
        "WebSocket",
        "XMLHttpRequest",
        "localStorage",
        "sessionStorage",
        "indexedDB",
        "navigator",
        "crypto",
        "setTimeout",
        "setInterval",
        "queueMicrotask",
        "Date",
        "globalThis",
        "self",
        "process",
      ],
      "no-restricted-properties": [
        "error",
        {
          object: "performance",
          property: "now",
          message: "Pass deterministic timestamps explicitly into pure kernel functions.",
        },
      ],
    },
  },
  {
    // Kernel reducers and peeks must never depend on the cross-lane I/O transport interface.
    files: ["src/kernel/**/*.{ts,tsx}"],
    ignores: ["src/kernel/transport.ts", "src/kernel/**/*.test.ts", "src/kernel/**/*.test.tsx"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "Identifier[name='PrivateChainTransport']",
          message:
            "Kernel reducers and peeks must only consume pure data nouns from ./transport, never PrivateChainTransport.",
        },
      ],
    },
  }
);
