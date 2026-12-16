import { defineConfig } from "vitest/config";

import "./test/setup/clear-vercel-env.js";
import { workflow } from "./src/testing/workflow-vitest-plugin.js";

export default defineConfig({
  plugins: [workflow()],
  resolve: {
    alias: [
      {
        find: /^#compiled\/(.+)\.js$/,
        replacement: new URL("./.generated/compiled/$1.js", import.meta.url).pathname,
      },
      {
        find: /^#(.+)\.js$/,
        replacement: new URL("./src/$1.ts", import.meta.url).pathname,
      },
    ],
  },
  test: {
    environment: "node",
    include: ["test/browser/**/*.test.ts"],
    setupFiles: ["./test/setup/clear-vercel-env.ts", "./test/setup/mock-ai-gateway.ts"],
    testTimeout: 60_000,
  },
});
