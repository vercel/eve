import { appendFileSync } from "node:fs";
import path from "node:path";

import unitConfig from "../packages/eve/vitest.unit.config.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

function safetyMutationPlugin(spec) {
  const target = path.resolve(ROOT, spec.file);
  return {
    name: "eve:safety-mutation",
    enforce: "pre",
    api: { vitest: { ignoreFsModuleCache: true } },
    configureVitest({ defineCacheKeyGenerator }) {
      defineCacheKeyGenerator(({ id }) =>
        path.resolve(id.split("?", 1)[0]) === target ? false : undefined,
      );
    },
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
const cachePath = process.env.EVE_SAFETY_MUTATION_CACHE_DIR;

const cacheOptions =
  cachePath !== undefined && cachePath !== ""
    ? { fsModuleCache: true, fsModuleCachePath: cachePath }
    : { fsModuleCache: false };

function singleFileMutationConfig(spec) {
  const baseProject = unitConfig.test?.projects?.[0]?.test ?? unitConfig.test;
  return {
    ...unitConfig,
    plugins: [...(unitConfig.plugins ?? []), safetyMutationPlugin(spec)],
    test: {
      ...baseProject,
      ...cacheOptions,
      include: spec.test ? [spec.test] : ["src/**/*.test.ts", "test/**/*.test.ts"],
      isolate: false,
    },
  };
}

export default mutation === undefined || mutation === ""
  ? {
      ...unitConfig,
      test: { ...unitConfig.test, ...cacheOptions },
    }
  : singleFileMutationConfig(JSON.parse(mutation));
