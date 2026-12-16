import { requireEveInternal } from "#shared/node-runtime.js";
import type { JustBashSandboxCreateOptions } from "#sandbox/contracts/just-bash-sandbox.js";
import type { createJustBashSandboxProvider as CreateJustBashSandboxProviderFn } from "#sandbox/runtime/bindings/just-bash.js";

export const createJustBashSandboxProvider: typeof CreateJustBashSandboxProviderFn = (
  options?: JustBashSandboxCreateOptions,
) =>
  requireEveInternal<typeof import("#sandbox/runtime/bindings/just-bash.js")>(
    "sandbox/runtime/bindings/just-bash.js",
    import.meta.url,
    "JustBashSandbox.environment()",
  ).createJustBashSandboxProvider(options);
