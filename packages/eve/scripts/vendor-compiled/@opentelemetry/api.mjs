import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadDeclaration } from "../_shared.mjs";

const require = createRequire(import.meta.url);
const commonJsEntry = require.resolve("@opentelemetry/api");
const esmEntry = join(dirname(commonJsEntry), "..", "esm", "index.js");
const wrapperEntry = fileURLToPath(
  new URL("./entries/@opentelemetry/api.mjs", new URL("../", import.meta.url)),
);

const preserveApiSingleton = {
  name: "eve:preserve-opentelemetry-api-singleton",
  resolveId(source) {
    return source === "@opentelemetry/api" ? esmEntry : null;
  },
};

export default {
  packageName: "@opentelemetry/api",
  compiledPath: "@opentelemetry/api",
  bundling: "standalone",
  entries: [
    {
      input: wrapperEntry,
      outputPath: "index",
      declaration: await loadDeclaration("@opentelemetry/api.d.ts"),
    },
  ],
  plugins: [preserveApiSingleton],
  sharedSpecifiers: {
    "@opentelemetry/api": "index",
  },
};
