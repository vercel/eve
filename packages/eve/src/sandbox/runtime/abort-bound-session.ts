import { forwardSessionFastPaths } from "#sandbox/runtime/internal-shell.js";
import type {
  SandboxReadBinaryFileOptions,
  SandboxReadFileOptions,
  SandboxReadTextFileOptions,
  SandboxRemovePathOptions,
  SandboxRunOptions,
  SandboxSession,
  SandboxSpawnOptions,
  SandboxWriteBinaryFileOptions,
  SandboxWriteFileOptions,
  SandboxWriteFilesOptions,
  SandboxWriteTextFileOptions,
} from "#shared/sandbox-session.js";

export function bindSandboxAbortSignal<TSession extends SandboxSession>(
  session: TSession,
  abortSignal: AbortSignal,
): TSession {
  const compose = (callSignal: AbortSignal | undefined): AbortSignal =>
    AbortSignal.any(callSignal === undefined ? [abortSignal] : [abortSignal, callSignal]);

  const bound = {
    ...session,
    run: (options: SandboxRunOptions) => {
      const signal =
        Reflect.get(options, Symbol.for("eve.sandbox.cleanup")) === true
          ? AbortSignal.timeout(5_000)
          : compose(options.signal);
      return session.run({ ...options, signal });
    },
    spawn: (options: SandboxSpawnOptions) =>
      session.spawn({ ...options, signal: compose(options.signal) }),
    readFile: (options: SandboxReadFileOptions) =>
      session.readFile({ ...options, signal: compose(options.signal) }),
    readBinaryFile: (options: SandboxReadBinaryFileOptions) =>
      session.readBinaryFile({ ...options, signal: compose(options.signal) }),
    readTextFile: (options: SandboxReadTextFileOptions) =>
      session.readTextFile({ ...options, signal: compose(options.signal) }),
    writeFile: (options: SandboxWriteFileOptions) =>
      session.writeFile({ ...options, signal: compose(options.signal) }),
    writeBinaryFile: (options: SandboxWriteBinaryFileOptions) =>
      session.writeBinaryFile({ ...options, signal: compose(options.signal) }),
    writeTextFile: (options: SandboxWriteTextFileOptions) =>
      session.writeTextFile({ ...options, signal: compose(options.signal) }),
    writeFiles: (options: SandboxWriteFilesOptions) =>
      session.writeFiles({ ...options, signal: compose(options.signal) }),
    removePath: (options: SandboxRemovePathOptions) =>
      session.removePath({ ...options, signal: compose(options.signal) }),
  } satisfies SandboxSession;

  return forwardSessionFastPaths(session, bound as TSession, compose);
}
