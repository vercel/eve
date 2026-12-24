import { isAbsolute } from "node:path";

import type { RolldownOutput } from "rolldown";

import { contextScopeValue, withContextScopeValue } from "#context/container.js";

const SOURCE_MODULE_RECORDER_KEY = Symbol.for("eve.bundled-source-module-recorder");
const NODE_MODULES_PATTERN = /[/\\]node_modules[/\\]/;

export async function collectBundledSourceModules<T>(
  fn: () => Promise<T>,
): Promise<{ readonly sourceModules: ReadonlySet<string>; readonly value: T }> {
  const sourceModules = new Set<string>();
  const value = await withContextScopeValue(SOURCE_MODULE_RECORDER_KEY, sourceModules, fn);
  return { sourceModules, value };
}

export function recordBundledSourceModules(output: RolldownOutput): void {
  const sourceModules = contextScopeValue<Set<string>>(SOURCE_MODULE_RECORDER_KEY);
  if (sourceModules === undefined) return;
  for (const item of output.output) {
    if (item.type !== "chunk") continue;
    for (const moduleId of item.moduleIds) {
      const path = moduleId.split("?", 1)[0]!;
      if (path.startsWith("\0") || !isAbsolute(path) || NODE_MODULES_PATTERN.test(path)) continue;
      sourceModules.add(path);
    }
  }
}
