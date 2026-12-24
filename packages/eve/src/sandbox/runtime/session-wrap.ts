import { forwardSessionFastPaths } from "#sandbox/runtime/internal-shell.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

function hasConflictingInvariant(target: object, overrides: Record<string, unknown>): boolean {
  for (const key of Object.keys(overrides)) {
    const desc = Reflect.getOwnPropertyDescriptor(target, key);
    if (
      desc !== undefined &&
      !desc.configurable &&
      !desc.writable &&
      !Object.is(desc.value, overrides[key])
    ) {
      return true;
    }
  }
  return false;
}

export function wrapSandboxSession<
  TSession extends SandboxSession,
  TOverrides extends Record<string, unknown> = Record<string, never>,
>(
  session: TSession,
  overrides: TOverrides,
  composeSignal?: (callSignal: AbortSignal | undefined) => AbortSignal,
): TSession & TOverrides {
  const needsShadowTarget = hasConflictingInvariant(session, overrides);
  const proxyTarget = needsShadowTarget
    ? (Object.create(Object.getPrototypeOf(session)) as TSession)
    : session;

  const wrapped = new Proxy(proxyTarget, {
    get(_target, prop) {
      if (typeof prop === "string" && Object.hasOwn(overrides, prop)) {
        return overrides[prop];
      }
      const value = Reflect.get(session, prop, session);
      if (typeof value !== "function") return value;
      const desc = needsShadowTarget ? undefined : Reflect.getOwnPropertyDescriptor(session, prop);
      return desc !== undefined && !desc.configurable && !desc.writable
        ? value
        : value.bind(session);
    },
    ...(needsShadowTarget && {
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop === "string" && Object.hasOwn(overrides, prop)) {
          return {
            configurable: true,
            enumerable: true,
            value: overrides[prop],
            writable: true,
          };
        }
        const desc = Reflect.getOwnPropertyDescriptor(session, prop);
        return desc === undefined ? undefined : { ...desc, configurable: true };
      },
      getPrototypeOf() {
        return Object.getPrototypeOf(session);
      },
      ownKeys() {
        return Array.from(new Set([...Reflect.ownKeys(session), ...Reflect.ownKeys(overrides)]));
      },
    }),
    has(_target, prop) {
      return (typeof prop === "string" && Object.hasOwn(overrides, prop)) || prop in session;
    },
  }) as TSession & TOverrides;

  return forwardSessionFastPaths(session, wrapped, composeSignal);
}
