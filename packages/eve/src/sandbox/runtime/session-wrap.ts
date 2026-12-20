import { forwardSessionFastPaths } from "#sandbox/runtime/internal-shell.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

export function wrapSandboxSession<
  TSession extends SandboxSession,
  TOverrides extends Record<string, unknown> = Record<string, never>,
>(
  session: TSession,
  overrides: TOverrides,
  composeSignal?: (callSignal: AbortSignal | undefined) => AbortSignal,
): TSession & TOverrides {
  const wrapped = new Proxy(session, {
    get(target, prop) {
      if (typeof prop === "string" && Object.hasOwn(overrides, prop)) {
        return overrides[prop];
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      const desc = Reflect.getOwnPropertyDescriptor(target, prop);
      return desc !== undefined && !desc.configurable && !desc.writable
        ? value
        : value.bind(target);
    },
    has(target, prop) {
      return (typeof prop === "string" && Object.hasOwn(overrides, prop)) || prop in target;
    },
  }) as TSession & TOverrides;

  return forwardSessionFastPaths(session, wrapped, composeSignal);
}
