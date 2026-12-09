import { appendFileSync } from "node:fs";
import path from "node:path";

import unitConfig from "../packages/eve/vitest.unit.config.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

function safetyMutationPlugin(spec) {
  const target = path.resolve(ROOT, spec.file);
  return {
    name: "eve:safety-mutation",
    enforce: "pre",
    transform(code, id) {
      if (path.resolve(id.split("?", 1)[0]) !== target) return null;
      const occurrences = code.split(spec.find).length - 1;
      if (occurrences !== 1) {
        throw new Error(
          `Safety mutation ${spec.id}: "find" must occur exactly once in ${spec.file}, found ${occurrences}.`,
        );
      }
      appendFileSync(spec.marker, `${spec.id}\n`);
      return { code: code.replace(spec.find, () => spec.replace), map: null };
    },
  };
}

const mutation = process.env.EVE_SAFETY_MUTATION;

export default mutation === undefined || mutation === ""
  ? unitConfig
  : {
      ...unitConfig,
      plugins: [...(unitConfig.plugins ?? []), safetyMutationPlugin(JSON.parse(mutation))],
      // Vitest keys its on-disk transform cache by plugin name, not by this plugin's options, so
      // a mutated run must neither read a cached module nor leave a sabotaged one behind.
      test: { ...unitConfig.test, fsModuleCache: false },
    };
