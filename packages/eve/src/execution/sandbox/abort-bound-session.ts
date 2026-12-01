import { forwardSessionFastPaths } from "#execution/sandbox/internal-shell.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

const SIGNAL_METHODS = [
  "run",
  "spawn",
  "readFile",
  "readBinaryFile",
  "readTextFile",
  "writeFile",
  "writeBinaryFile",
  "writeTextFile",
  "writeFiles",
  "removePath",
] as const;

export function bindSandboxAbortSignal<TSession extends SandboxSession>(
  session: TSession,
  abortSignal: AbortSignal,
): TSession {
  const compose = (callSignal: AbortSignal | undefined): AbortSignal =>
    AbortSignal.any(callSignal === undefined ? [abortSignal] : [abortSignal, callSignal]);
  const wrapped: Record<string, unknown> = { ...(session as object) };
  for (const method of SIGNAL_METHODS) {
    const fn = session[method] as (options: { readonly signal?: AbortSignal }) => unknown;
    wrapped[method] = (options: { readonly signal?: AbortSignal }) =>
      fn({ ...options, signal: compose(options.signal) });
  }
  return forwardSessionFastPaths(session, wrapped as TSession, compose);
}
