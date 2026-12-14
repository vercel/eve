import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { build } = createRequire(new URL("../../packages/eve/package.json", import.meta.url))(
  "rolldown",
);
const entry = new URL("../../dist/scriptc/session.mjs", import.meta.url);
const { output } = await build({
  input: fileURLToPath(new URL("./session.mjs", import.meta.url)),
  platform: "browser",
  resolve: { conditionNames: ["eve-source", "browser", "import", "default"] },
  transform: { define: { process: "undefined", Buffer: "undefined" } },
  output: { comments: { jsdoc: false }, codeSplitting: false, format: "esm" },
  write: false,
});
assert.equal(output.length, 1);
assert.deepEqual(output[0].imports, []);
mkdirSync(new URL(".", entry), { recursive: true });
// Only the diagnostic bundle skips type inference on the generated JavaScript.
writeFileSync(entry, `// @ts-nocheck\n${output[0].code}`);
await import(entry.href);
