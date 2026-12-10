import type * as AsyncHooks from "node:async_hooks";
import type * as NodeCrypto from "node:crypto";
import type * as NodeModule from "node:module";

interface OptionalNodeBuiltins {
  readonly "node:async_hooks": typeof AsyncHooks;
  readonly "node:crypto": typeof NodeCrypto;
  readonly "node:module": typeof NodeModule;
}

export const nodeBuffer: typeof Buffer | undefined =
  typeof Buffer === "function" ? Buffer : undefined;

export function readEnv(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}

export function nodeCwd(): string | undefined {
  return typeof process === "undefined" ? undefined : process.cwd();
}

export function nodeBuiltin<const Id extends keyof OptionalNodeBuiltins>(
  id: Id,
): OptionalNodeBuiltins[Id] | undefined {
  return typeof process === "undefined"
    ? undefined
    : (process.getBuiltinModule?.(id as string) as OptionalNodeBuiltins[Id] | undefined);
}
