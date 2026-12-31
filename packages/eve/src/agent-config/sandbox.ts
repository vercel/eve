import { getBoundSandboxEnvironment, isSandboxEnvironment } from "#context/sandbox-environment.js";

const PARENT_SANDBOX_SYMBOL = Symbol.for("eve.sandbox-parent-definition");

export function isParentSandboxConfig(sandbox: unknown): boolean {
  return typeof sandbox === "function" && Reflect.get(sandbox, PARENT_SANDBOX_SYMBOL) === true;
}

export function extractSandboxProviderName(sandbox: unknown): string | undefined {
  if (isSandboxEnvironment(sandbox)) return sandbox.provider;
  if (typeof sandbox === "function") return getBoundSandboxEnvironment(sandbox)?.provider;
  const env =
    typeof sandbox === "object" && sandbox !== null
      ? (sandbox as { readonly environment?: unknown }).environment
      : undefined;
  return isSandboxEnvironment(env) ? env.provider : undefined;
}
