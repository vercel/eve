import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith("?raw")) {
      const source = readFileSync(fileURLToPath(url.slice(0, -4)), "utf8");
      return {
        format: "module",
        shortCircuit: true,
        source: `export default ${JSON.stringify(source)};`,
      };
    }
    return nextLoad(url, context);
  },
});
