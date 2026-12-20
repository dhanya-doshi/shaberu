import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      // Keep parity with next.config.ts: the worker bundles uccharan's raw
      // wasm-bindgen glue, which the package's `exports` map does not expose.
      "uccharan-wasm": path.join(
        rootDir,
        "node_modules",
        "uccharan",
        "dist",
        "uccharan_wasm.js",
      ),
    },
  },
});
