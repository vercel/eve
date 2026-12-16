import { requireEveInternal } from "#shared/node-runtime.js";
import type { WithEveConfigFunction, WithEveConfigInput, WithEveOptions } from "./with-eve.js";

export function withEve<TConfig extends object>(
  configOrFunction: WithEveConfigInput<TConfig>,
  options?: WithEveOptions,
): WithEveConfigFunction<TConfig> {
  return requireEveInternal<typeof import("./with-eve.js")>(
    "framework/adapters/next/with-eve.js",
    import.meta.url,
    "withEve()",
  ).withEve(configOrFunction, options);
}
