import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { Readable, Writable } from "node:stream";

import { getVercelOidcToken } from "#compiled/@vercel/oidc/index.js";
import type { Sandbox } from "#compiled/@vercel/sandbox/index.js";
import {
  VERCEL_EVE_GIT_SANDBOX_IMAGE,
  VERCEL_EVE_SANDBOX_IMAGE,
} from "#execution/sandbox/bindings/eve-image.js";
import type { ConnectionCommandOptions } from "#execution/sandbox/internal-shell.js";
import { createSandboxProviderIdentity } from "#execution/sandbox/transport-node.js";
import {
  adaptMultiplexedCommandToSandboxProcess,
  BASE_RUNTIME_SETUP_SCRIPT,
  completedProcess,
  createTransportConnection,
  sandboxConnectionDisposal,
} from "#execution/sandbox/transport.js";
import { createLogger } from "#internal/logging.js";
import { withPackageUserAgent } from "#internal/user-agent.js";
import {
  SANDBOX_AGENT_ENV,
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxConnection,
  type SandboxJson,
  type SandboxProviderImplementation,
} from "#public/sandbox/provider.js";
import type {
  VercelSandboxMountMode,
  VercelSandboxMounts,
  VercelSandboxRuntimeOptions,
} from "#public/sandbox/vercel-sandbox.js";
import type { VercelSandboxSession } from "#public/sandbox/vercel.js";
import { WORKSPACE_ROOT } from "#runtime/workspace/types.js";
import { isObject } from "#shared/guards.js";
import type { SandboxNetworkPolicy } from "#shared/sandbox-network-policy.js";
import {
  invalidPreparedSandboxArtifactError,
  invalidSandboxSessionStateError,
} from "#shared/sandbox-recorded-data-error.js";
import { decodeVercelOidcTokenClaims } from "#shared/vercel-project.js";
import { shellQuote } from "#shared/shell-quote.js";

type VercelModule = typeof import("#compiled/@vercel/sandbox/index.js");
export type VercelCreateOptions = NonNullable<Parameters<VercelModule["Sandbox"]["create"]>[0]>;
type VercelSandboxCreateParams = VercelCreateOptions & {
  readonly name: string;
  readonly persistent: boolean;
  readonly source?: VercelCreateOptions["source"];
  tags?: Record<string, string> | undefined;
  readonly [key: `__${string}`]: unknown;
};

export type VercelSandboxPreparedArtifact = { readonly snapshotId?: string };
export type VercelSandboxSessionState = { readonly sandboxName: string; readonly version: 3 };
export type VercelSandboxExtensions = Pick<VercelSandboxSession, "name" | "setNetworkPolicy">;
export interface VercelSandboxCredentials {
  readonly projectId: string;
  readonly teamId: string;
  readonly token: string;
}

const log = createLogger("execution.sandbox.vercel");
const DEFAULT_SANDBOX_TIMEOUT_MS = 30 * 60 * 1_000;
const VERCEL_SANDBOX_TAG_LIMIT = 5;
const VERCEL_TOOL_SESSION_SNAPSHOT_EXPIRATION_MS = 24 * 60 * 60 * 1000;
const boundedStream = (): {
  readonly readable: ReadableStream<Uint8Array>;
  readonly sink: Writable;
  close(): void;
} => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;
  const readable = new ReadableStream<Uint8Array>({
    start(next) {
      controller = next;
    },
  });
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (!closed) controller?.enqueue(new Uint8Array(chunk));
      callback();
    },
  });
  return {
    close() {
      if (closed) return;
      closed = true;
      controller?.close();
    },
    readable,
    sink,
  };
};

const REALPATH_ARGUMENT_BYTES = 64 * 1024;
const EXCLUDED_IDENTITY_KEYS = new Set(["fetch", "projectId", "signal", "teamId", "token"]);
const BASE_RUNTIME_PROTECTED_PATHS = [
  WORKSPACE_ROOT,
  "/dev/fd",
  "/proc/self/fd",
  "/bin",
  "/sbin",
  "/etc",
  "/usr/bin",
  "/usr/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
  "/home/vercel-sandbox/.local/bin",
  "/lib",
  "/lib64",
  "/usr/lib",
  "/usr/lib64",
] as const;

export function createVercelSandbox(
  input: {
    readonly createSandbox?: (args: {
      readonly createOptions: VercelSandboxCreateParams;
      readonly sandboxModule: VercelModule;
    }) => Promise<Sandbox>;
    readonly createOptions?: VercelCreateOptions;
    readonly loadSandboxModule?: () => Promise<VercelModule>;
  } = {},
): SandboxProviderImplementation<
  VercelSandboxRuntimeOptions,
  VercelSandboxPreparedArtifact,
  VercelSandboxSessionState,
  VercelSandboxExtensions
> {
  const loadMod = input.loadSandboxModule ?? (() => import("#compiled/@vercel/sandbox/index.js"));
  const baseOpts: VercelCreateOptions & { readonly timeout: number } = {
    ...input.createOptions,
    env: { ...SANDBOX_AGENT_ENV, ...input.createOptions?.env },
    timeout: input.createOptions?.timeout ?? DEFAULT_SANDBOX_TIMEOUT_MS,
  };
  const image = baseOpts.image ?? VERCEL_EVE_SANDBOX_IMAGE;
  const usesEveBase =
    baseOpts.source === undefined &&
    (image === VERCEL_EVE_SANDBOX_IMAGE || image === VERCEL_EVE_GIT_SANDBOX_IMAGE);

  const createSdk =
    input.createSandbox ??
    (async ({ createOptions, sandboxModule }) => {
      const { image: img, runtime: _, source, ...rest } = createOptions;
      const opts = {
        ...rest,
        ...(await resolveVercelSandboxCredentials(createOptions)),
        fetch: vercelFetch(createOptions),
      };
      return source?.type === "snapshot"
        ? await sandboxModule.Sandbox.create({ ...opts, source })
        : await sandboxModule.Sandbox.create({
            ...opts,
            source,
            image: img ?? VERCEL_EVE_SANDBOX_IMAGE,
          });
    });

  const getNamed = async (
    mod: VercelModule,
    opts: VercelCreateOptions,
    name: string,
    signal?: AbortSignal,
  ): Promise<Sandbox | null> => {
    try {
      return await mod.Sandbox.get({
        ...(await resolveVercelSandboxCredentials(opts)),
        fetch: vercelFetch(opts),
        name,
        resume: false,
        signal: signal ?? opts.signal,
      });
    } catch (error) {
      if (hasStatus(error, 404)) return null;
      throw new Error(`Failed to look up Vercel sandbox "${name}": ${errorMessage(error)}`, {
        cause: error,
      });
    }
  };

  const sessionName = (sessionId: string) =>
    `eve-sbx-vercel-${createSandboxProviderIdentity({ sessionId, version: 2 }).slice(0, 32)}`;

  const stopIfRunning = async (sandbox: Sandbox, signal?: AbortSignal) => {
    if (sandbox.status === "running" || sandbox.status === "pending") {
      await sandbox.stop(signal === undefined ? undefined : { signal });
    }
  };

  return {
    async onSessionEnd(context, state, { signal }) {
      const sandbox = await getNamed(
        await loadMod(),
        baseOpts,
        state?.sandboxName ?? sessionName(context.session.id),
        signal,
      );
      if (sandbox === null) return;
      try {
        await stopIfRunning(sandbox);
        await sandbox.delete({ deleteOrphanSnapshots: true, signal });
      } catch (error) {
        if (!hasStatus(error, 404)) throw error;
      }
    },
    async onSessionIdle(context, state, { signal }) {
      const sandbox = await getNamed(
        await loadMod(),
        baseOpts,
        state?.sandboxName ?? sessionName(context.session.id),
        signal,
      );
      if (sandbox === null) return;
      try {
        await stopIfRunning(sandbox, signal);
      } catch (error) {
        if (!hasStatus(error, 404)) throw error;
      }
    },
    async prepare(context) {
      if (context.isEmpty && baseOpts.source === undefined) return {};
      try {
        const templateKey = `eve-sbx-tpl-vercel-${context
          .templateKey({
            createOptions: Object.fromEntries(
              Object.entries(baseOpts).filter(([k]) => !EXCLUDED_IDENTITY_KEYS.has(k)),
            ),
            resolvedImage: baseOpts.source === undefined ? image : undefined,
            version: 4,
          })
          .slice(0, 32)}`;
        const mod = await loadMod();
        const pointer = await getNamed(mod, baseOpts, templateKey);
        const published = pointer?.sourceSnapshotId;
        if (published !== undefined) {
          let created = false;
          try {
            const snap = await mod.Snapshot.get({
              ...(await resolveVercelSandboxCredentials(baseOpts)),
              fetch: vercelFetch(baseOpts),
              signal: baseOpts.signal,
              snapshotId: published,
            });
            created = snap.status === "created";
          } catch (error) {
            if (!hasStatus(error, 404) && !hasStatus(error, 410)) {
              throw new Error(
                `Failed to look up Vercel snapshot "${published}": ${errorMessage(error)}`,
                {
                  cause: error,
                },
              );
            }
          }
          if (created) {
            context.log("reusing prepared sandbox template");
            return { snapshotId: published };
          }
        }

        const sandbox = await createSdk({
          sandboxModule: mod,
          createOptions: {
            ...baseOpts,
            name: `${templateKey}-${randomBytes(4).toString("hex")}`,
            networkPolicy: "allow-all",
            persistent: false,
          },
        });
        let snapshotId: string;
        try {
          context.log("preparing base runtime inside sandbox");
          await ensureVercelBaseRuntime(sandbox);
          if (baseOpts.networkPolicy !== undefined) {
            await sandbox.update({ networkPolicy: baseOpts.networkPolicy });
          }
          const conn = createVercelConnection(sandbox, stopIfRunning);
          try {
            await context.populate(conn);
          } finally {
            await sandboxConnectionDisposal(conn)?.();
          }
          await ensureVercelBaseRuntime(sandbox);
          snapshotId = (await sandbox.snapshot()).snapshotId;
        } finally {
          await sandbox.delete().catch((err: unknown) => {
            context.log(`could not delete sandbox ${sandbox.name}: ${errorMessage(err)}`);
          });
        }

        await (async () => {
          if (pointer !== null) {
            await pointer.delete().catch((err: unknown) => {
              if (!hasStatus(err, 404)) throw err;
            });
          }
          const { image: _i, runtime: _r, source: _s, ...rest } = baseOpts;
          try {
            const next = await createSdk({
              sandboxModule: mod,
              createOptions: {
                ...rest,
                name: templateKey,
                persistent: false,
                source: { snapshotId, type: "snapshot" },
              },
            });
            await stopIfRunning(next);
          } catch (err) {
            if (!isNameConflictError(err)) throw err;
          }
        })().catch((err: unknown) => {
          context.log(`could not publish sandbox template: ${errorMessage(err)}`);
        });
        return { snapshotId };
      } catch (error) {
        throw new Error(`Failed to prepare Vercel sandbox snapshot: ${errorMessage(error)}`, {
          cause: error,
        });
      }
    },
    async resume(_context, artifactValue, stateValue) {
      const prepared = parseArtifact(artifactValue);
      if (
        !isObject(stateValue) ||
        stateValue.version !== 3 ||
        typeof stateValue.sandboxName !== "string"
      ) {
        throw invalidSandboxSessionStateError("Vercel sandbox");
      }
      const sandbox = await getNamed(await loadMod(), baseOpts, stateValue.sandboxName);
      if (sandbox === null) {
        throw new SandboxSessionGoneError(
          `Vercel sandbox session "${stateValue.sandboxName}" no longer exists.`,
        );
      }
      const canSkipBase =
        sandbox.status === "running" &&
        usesEveBase &&
        prepared.snapshotId !== undefined &&
        sandbox.sourceSnapshotId === prepared.snapshotId &&
        mountsSafeForBase(sandbox.mounts) &&
        mountsSafeForBase(baseOpts.mounts);
      if (!canSkipBase) {
        try {
          await ensureVercelBaseRuntime(sandbox);
        } catch (error) {
          if (isSnapshotNotFoundError(error)) {
            throw new SandboxSessionGoneError(
              `Vercel sandbox session "${stateValue.sandboxName}" can no longer resume: its snapshot expired or was deleted.`,
            );
          }
          throw error;
        }
      }
      return createVercelConnection(sandbox, stopIfRunning);
    },
    async start(context, options, artifactValue) {
      const sandboxName = sessionName(context.session.id);
      const artifact = parseArtifact(artifactValue);
      const { mounts, networkPolicy, ...runtimeOpts } = options ?? {};
      const toolSession = context.kind === "tool-session";
      const sessionOpts: VercelCreateOptions = {
        ...baseOpts,
        ...runtimeOpts,
        ...(networkPolicy !== undefined && {
          networkPolicy: networkPolicy as NonNullable<VercelCreateOptions["networkPolicy"]>,
        }),
        env: { ...SANDBOX_AGENT_ENV, ...(runtimeOpts.env ?? baseOpts.env) },
        ...(toolSession && {
          keepLastSnapshots: { count: 1 },
          snapshotExpiration: VERCEL_TOOL_SESSION_SNAPSHOT_EXPIRATION_MS,
        }),
      };
      const tags = resolveTags(sessionOpts.tags, { sessionId: context.session.id });
      const resolvedMounts = mounts === undefined ? undefined : toVercelMounts(mounts);
      const mod = await loadMod();
      const inheritsBase =
        artifact.snapshotId !== undefined &&
        mountsSafeForBase(resolvedMounts ?? sessionOpts.mounts) &&
        usesEveBase;

      const ensureOne = async (): Promise<{ created: boolean; sandbox: Sandbox }> => {
        if (toolSession) {
          const existing = await getNamed(mod, sessionOpts, sandboxName);
          if (existing !== null) {
            await syncTags(existing, tags);
            return { created: false, sandbox: existing };
          }
        }
        const opts: VercelCreateOptions = {
          ...sessionOpts,
          ...(resolvedMounts !== undefined && { mounts: resolvedMounts }),
        };
        let params: VercelSandboxCreateParams;
        if (artifact.snapshotId === undefined) {
          params = { ...opts, name: sandboxName, persistent: true };
        } else {
          const { image: _i, runtime: _r, source: _s, ...rest } = opts;
          params = {
            ...rest,
            name: sandboxName,
            persistent: true,
            source: { snapshotId: artifact.snapshotId, type: "snapshot" },
          };
        }
        if (tags !== undefined) params.tags = tags;
        try {
          return {
            created: true,
            sandbox: await createSdk({ createOptions: params, sandboxModule: mod }),
          };
        } catch (error) {
          if (toolSession && !isNameConflictError(error)) throw error;
          const winner = await getNamed(mod, sessionOpts, sandboxName).catch(() => null);
          if (winner === null) throw error;
          await syncTags(winner, tags);
          return { created: false, sandbox: winner };
        }
      };

      const ensureBase = async (s: { created: boolean; sandbox: Sandbox }) => {
        if (!(s.created && inheritsBase)) await ensureVercelBaseRuntime(s.sandbox);
      };

      try {
        let session = await ensureOne();
        try {
          await ensureBase(session);
        } catch (error) {
          const isExpired = toolSession ? isSnapshotNotFoundError(error) : hasStatus(error, 410);
          if (session.created || !isExpired) throw error;
          try {
            const stale = await mod.Sandbox.get({
              ...(await resolveVercelSandboxCredentials(sessionOpts)),
              fetch: vercelFetch(sessionOpts),
              name: session.sandbox.name,
              resume: false,
            });
            await stale.delete({ deleteOrphanSnapshots: true });
          } catch (delErr) {
            if (!hasStatus(delErr, 404)) throw delErr;
          }
          session = await ensureOne();
          await ensureBase(session);
        }
        return {
          connection: createVercelConnection(session.sandbox, stopIfRunning),
          state: { sandboxName, version: 3 },
        };
      } catch (error) {
        if (hasStatus(error, 410) && artifact.snapshotId !== undefined) {
          throw new SandboxTemplateNotProvisionedError({
            providerName: "vercel",
            reason: "The Vercel Sandbox snapshot expired or was deleted.",
            templateKey: artifact.snapshotId,
          });
        }
        throw new Error(
          `Failed to open Vercel sandbox session "${context.session.id}": ${errorMessage(error)}`,
          { cause: error },
        );
      }
    },
    toolSessions: true,
  };
}

function createVercelConnection(
  sandbox: Sandbox,
  stopIfRunning: (sandbox: Sandbox, signal?: AbortSignal) => Promise<void>,
): SandboxConnection<VercelSandboxExtensions> {
  let timeout: ReturnType<typeof createVercelTimeout> | undefined;
  let disposed = false;
  let closing: Promise<void> | undefined;
  const activeTimeout = async () => {
    while (closing !== undefined) await closing;
    if (disposed) {
      throw new Error(
        "This sandbox handle belongs to a finished execution scope. Call ctx.getSandbox() in the current scope.",
      );
    }
    return (timeout ??= createVercelTimeout(sandbox));
  };
  const close = (stop = false): Promise<void> => {
    const next = Promise.resolve(closing)
      .catch(() => undefined)
      .then(async () => {
        const current = timeout;
        timeout = undefined;
        await current?.close();
        if (stop) await stopIfRunning(sandbox);
      })
      .finally(() => {
        if (closing === next) closing = undefined;
      });
    return (closing = next);
  };
  const withLease = async <T>(
    signal: AbortSignal | undefined,
    fn: (release: () => void) => Promise<T>,
  ): Promise<T> => {
    const release = await (await activeTimeout()).acquire(signal);
    try {
      return await fn(release);
    } catch (error) {
      release();
      throw error;
    }
  };
  const runSingle = (args: string[], options: ConnectionCommandOptions) =>
    withLease(options.signal, async (release) => {
      let started: { kill?(): PromiseLike<void> } | undefined;
      let done = false;
      const kill = () => {
        if (done || started === undefined) return;
        done = true;
        void Promise.resolve(started.kill?.()).catch(() => undefined);
      };
      options.signal?.addEventListener("abort", kill, { once: true });
      try {
        const finished = await sandbox.runCommand({
          args,
          cmd: "bash",
          cwd: options.workingDirectory,
          detached: false,
          env: options.env,
          onStart(cmd) {
            started = cmd;
            if (options.signal?.aborted) kill();
          },
          signal: options.signal,
        });
        done = true;
        const [stdout, stderr] = await Promise.all([finished.stdout(), finished.stderr()]);
        return { exitCode: finished.exitCode, stderr, stdout };
      } catch (error) {
        if (options.signal?.aborted) {
          kill();
          throw options.signal.reason;
        }
        throw error;
      } finally {
        done = true;
        options.signal?.removeEventListener("abort", kill);
        release();
      }
    });

  return createTransportConnection({
    dispose: async () => {
      disposed = true;
      await close();
    },
    extensions: {
      name: sandbox.name,
      setNetworkPolicy: async (policy: SandboxNetworkPolicy) =>
        (await activeTimeout()).run(async () => {
          await sandbox.update({
            networkPolicy: policy as NonNullable<VercelCreateOptions["networkPolicy"]>,
          });
        }),
    },
    async exec(options) {
      if (options.mode === "bounded") {
        return await withLease(options.signal, async (release) => {
          const stdout = boundedStream();
          const stderr = boundedStream();
          let started: { kill?(): PromiseLike<void> } | undefined;
          let killRequested = false;
          let released = false;
          const finish = () => {
            if (released) return;
            released = true;
            release();
          };
          const requestKill = () => {
            if (killRequested) return;
            killRequested = true;
            void Promise.resolve(started?.kill?.()).catch(() => undefined);
            stdout.close();
            stderr.close();
            finish();
          };
          options.signal?.addEventListener("abort", requestKill, { once: true });
          if (options.signal?.aborted) requestKill();
          const finished = Promise.resolve(
            sandbox.runCommand({
              args: ["-lc", options.command],
              cmd: "bash",
              cwd: options.workingDirectory,
              detached: false,
              env: options.env,
              onStart(command) {
                started = command;
                if (killRequested) {
                  void Promise.resolve(command.kill?.()).catch(() => undefined);
                }
              },
              signal: options.signal,
              stderr: stderr.sink,
              stdout: stdout.sink,
            }),
          );
          const settled = finished.then(
            (command) => {
              options.signal?.removeEventListener("abort", requestKill);
              stdout.close();
              stderr.close();
              finish();
              return { exitCode: command.exitCode ?? 1 };
            },
            (error: unknown) => {
              options.signal?.removeEventListener("abort", requestKill);
              stdout.close();
              stderr.close();
              finish();
              throw error;
            },
          );
          return {
            kill: async () => {
              requestKill();
            },
            stderr: stderr.readable,
            stdout: stdout.readable,
            wait: () => settled,
          };
        });
      }
      if (options.mode !== "stream") {
        const args =
          options.shell === "plain"
            ? ["--noprofile", "--norc", "-c", options.command]
            : ["-lc", options.command];
        return completedProcess(
          await runSingle(args, {
            command: options.command,
            env: options.env ?? {},
            workingDirectory: options.workingDirectory,
            ...(options.signal !== undefined && { signal: options.signal }),
          }),
        );
      }
      return await withLease(options.signal, async (release) => {
        const command = await sandbox.runCommand({
          args: ["-lc", options.command],
          cmd: "bash",
          cwd: options.workingDirectory,
          detached: true,
          env: options.env,
          signal: options.signal,
          stdin: options.stdin,
        });
        const finished = command.wait({ signal: options.signal });
        void finished.then(release, release);
        return adaptMultiplexedCommandToSandboxProcess({
          abortSignal: options.signal,
          command: {
            async kill() {
              await command.kill();
              release();
            },
            logs: (opts) => command.logs(opts),
            wait: () => finished,
          },
          getOutput: (entry) => entry.stream,
          stdin: options.stdin === true ? command : undefined,
        });
      });
    },
    async readFile(options) {
      return await withLease(options.signal, async (release) =>
        normalizeReadStream(
          await sandbox.readFile({ path: options.path }, { signal: options.signal }),
          release,
        ),
      );
    },
    async stat(path) {
      const quoted = shellQuote(path);
      const result = await sandbox.runCommand({
        args: [
          "-c",
          `if [ -d ${quoted} ]; then printf dir; elif [ -e ${quoted} ]; then printf file; else exit 43; fi`,
        ],
        cmd: "sh",
        detached: false,
      });
      if (result.exitCode === 43) return null;
      if (result.exitCode !== 0) {
        const [stdout, stderr] = await Promise.all([result.stdout(), result.stderr()]);
        throw new Error(
          `Failed to stat "${path}" in the Vercel sandbox: ${(stderr || stdout).trim() || `exit ${result.exitCode}`}`,
        );
      }
      return { kind: (await result.stdout()).trim() === "dir" ? "directory" : "file" };
    },
    async removePath(options) {
      await (
        await activeTimeout()
      ).run(
        () =>
          sandbox.fs.rm(options.path, {
            force: options.force,
            recursive: options.recursive,
            signal: options.signal,
          }),
        options.signal,
      );
    },
    stop: () => close(true),
    async writeFiles(options) {
      if (options.files.length === 0) return;
      await (
        await activeTimeout()
      ).run(async () => {
        await sandbox.writeFiles(await resolveWriteFiles(sandbox, options.files, options.signal), {
          signal: options.signal,
        });
      }, options.signal);
    },
  });
}

async function resolveWriteFiles(
  sandbox: Sandbox,
  files: readonly { readonly content: Uint8Array; readonly path: string }[],
  signal?: AbortSignal,
): Promise<{ content: Uint8Array; path: string }[]> {
  const paths: string[] = [];
  let batch: string[] = [];
  let bytes = 0;
  const flush = async () => {
    const res = await sandbox.runCommand({
      args: ["-m", "-z", "--", ...batch],
      cmd: "realpath",
      signal,
    });
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to resolve Vercel Sandbox write paths with realpath: ${(await res.stderr()).trim()}`,
      );
    }
    const resolved = (await res.stdout()).split("\0").slice(0, -1);
    if (resolved.length !== batch.length) {
      throw new Error(
        `Failed to resolve Vercel Sandbox write paths: realpath printed ${resolved.length} paths for ${batch.length} files.`,
      );
    }
    paths.push(...resolved);
    batch = [];
    bytes = 0;
  };
  for (const file of files) {
    const n = Buffer.byteLength(file.path) + 1;
    if (batch.length > 0 && bytes + n > REALPATH_ARGUMENT_BYTES) await flush();
    batch.push(file.path);
    bytes += n;
  }
  await flush();
  return files.map((file, i) => {
    const p = paths[i];
    if (p === undefined || !p.startsWith("/")) {
      throw new Error(`Failed to resolve Vercel Sandbox write path: ${file.path}`);
    }
    return { content: file.content, path: p };
  });
}

async function ensureVercelBaseRuntime(sandbox: Sandbox): Promise<void> {
  const timeout = createVercelTimeout(sandbox);
  const tryCmd = async (cmd: string, args: string[]) => {
    const res = await sandbox.runCommand({ args, cmd });
    if (res.exitCode === 0) return null;
    const [out, err] = await Promise.all([res.stdout(), res.stderr()]);
    return [out.trim(), err.trim()].filter(Boolean).join("\n");
  };
  try {
    await timeout.run(async () => {
      const first = await tryCmd("bash", ["-lc", BASE_RUNTIME_SETUP_SCRIPT]);
      if (first === null) return;
      const second = await tryCmd("sudo", ["-n", "bash", "-lc", BASE_RUNTIME_SETUP_SCRIPT]);
      if (second === null) return;
      const out = [first, second].filter(Boolean).join("\n");
      throw new Error(`Failed to initialize Vercel sandbox base runtime.${out ? `\n${out}` : ""}`);
    });
  } finally {
    await timeout.close();
  }
}

function createVercelTimeout(sandbox: Sandbox) {
  const interval = Math.max(
    1,
    Math.min(60_000, Math.floor((sandbox.timeout ?? DEFAULT_SANDBOX_TIMEOUT_MS) / 3)),
  );
  let active = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let request: AbortController | undefined;
  let retryAt = 0;
  let warned = false;

  const extend = async () => {
    try {
      const timeout = sandbox.timeout;
      if (timeout === undefined || closed || active === 0 || Date.now() < retryAt) return;
      const session = sandbox.currentSession();
      if (session.status !== "running" && session.status !== "pending") return;
      const remaining =
        (session.startedAt ?? session.createdAt).getTime() + session.timeout - Date.now();
      if (remaining <= 0 || remaining > timeout / 2) return;
      retryAt = Date.now() + interval;
      request = new AbortController();
      await session.extendTimeout(timeout - remaining, {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(Math.min(10_000, interval))]),
      });
      warned = false;
    } catch (error) {
      if (request?.signal.aborted) retryAt = 0;
      else if (!warned) {
        warned = true;
        log.warn(
          "failed to extend an active Vercel sandbox's timeout; its current deadline still applies",
          {
            error,
            sandboxName: sandbox.name,
          },
        );
      }
    } finally {
      request = undefined;
    }
  };
  const renew = async () => {
    await pending;
    return (pending ??= extend().finally(() => {
      pending = undefined;
    }));
  };
  const schedule = () => {
    if (closed || active === 0 || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void renew().then(schedule);
    }, interval);
    timer.unref();
  };
  const acquire = async (signal?: AbortSignal): Promise<() => void> => {
    signal?.throwIfAborted();
    if (closed) {
      throw new Error(
        "The Vercel sandbox connection is closed. Request the sandbox again before using it.",
      );
    }
    active++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal?.removeEventListener("abort", release);
      if (--active === 0) {
        clearTimeout(timer);
        timer = undefined;
        request?.abort();
      }
    };
    signal?.addEventListener("abort", release, { once: true });
    await renew();
    schedule();
    if (closed) {
      release();
      throw new Error("The Vercel sandbox connection closed before the operation started.");
    }
    signal?.throwIfAborted();
    return release;
  };
  return {
    acquire,
    async run<T>(op: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      const release = await acquire(signal);
      try {
        return await op();
      } finally {
        release();
      }
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
      request?.abort();
      await pending;
    },
  };
}

function normalizeReadStream(
  stream: object | null,
  release: () => void,
): ReadableStream<Uint8Array> | null {
  if (stream === null) {
    release();
    return null;
  }
  const readable =
    "getReader" in stream && typeof stream.getReader === "function"
      ? (stream as ReadableStream<Uint8Array>)
      : stream instanceof Readable
        ? (Readable.toWeb(stream) as ReadableStream<Uint8Array>)
        : undefined;
  if (readable === undefined)
    throw new TypeError("Vercel Sandbox returned an unsupported file stream.");
  const reader = readable.getReader();
  const finish = () => {
    release();
    reader.releaseLock();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
        } else controller.enqueue(value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      try {
        await reader.cancel(reason);
      } finally {
        finish();
      }
    },
  });
}

export async function getVercelSandboxCredentials(
  createOptions: VercelCreateOptions,
): Promise<VercelSandboxCredentials> {
  const str = (v: unknown) => (typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined);
  const teamId =
    str(Reflect.get(createOptions, "teamId")) ??
    str(process.env.VERCEL_TEAM_ID) ??
    str(process.env.VERCEL_ORG_ID);
  const projectId =
    str(Reflect.get(createOptions, "projectId")) ?? str(process.env.VERCEL_PROJECT_ID);
  const withIds = (token: string | undefined): VercelSandboxCredentials | undefined =>
    token && teamId && projectId ? { projectId, teamId, token } : undefined;
  const explicit = withIds(str(Reflect.get(createOptions, "token")));
  if (explicit) return explicit;
  const accessToken = withIds(str(process.env.VERCEL_TOKEN));
  if (accessToken && !str(process.env.VERCEL_OIDC_TOKEN)) return accessToken;
  try {
    const oidcToken = await getVercelOidcToken({
      project: projectId,
      team: teamId,
      expirationBufferMs: 5 * 60_000,
    });
    const direct = withIds(oidcToken);
    if (direct) return direct;
    const claims = decodeVercelOidcTokenClaims(oidcToken);
    if (claims.ownerId === undefined || claims.projectId === undefined) {
      throw new Error("Invalid Vercel OIDC token: missing owner_id or project_id.");
    }
    return { projectId: claims.projectId, teamId: claims.ownerId, token: oidcToken };
  } catch (error) {
    if (accessToken) return accessToken;
    throw error;
  }
}

export async function resolveVercelSandboxCredentials(
  createOptions: VercelCreateOptions,
): Promise<VercelSandboxCredentials | Record<string, never>> {
  try {
    return await getVercelSandboxCredentials(createOptions);
  } catch {
    return {};
  }
}

const vercelFetch = (opts: VercelCreateOptions) => {
  const f = Reflect.get(opts, "fetch");
  return withPackageUserAgent(typeof f === "function" ? f : undefined);
};

function parseArtifact(artifact: SandboxJson): VercelSandboxPreparedArtifact {
  if (
    !isObject(artifact) ||
    (artifact.snapshotId !== undefined && typeof artifact.snapshotId !== "string")
  ) {
    throw invalidPreparedSandboxArtifactError("Vercel sandbox");
  }
  return artifact.snapshotId === undefined ? {} : { snapshotId: artifact.snapshotId };
}

function toVercelMounts(
  mounts: VercelSandboxMounts,
): Record<string, { readonly drive: string; readonly mode: VercelSandboxMountMode }> {
  return Object.fromEntries(
    Object.entries(mounts).map(([path, m]) => [
      path,
      "mode" in m ? { drive: m.drive, mode: m.mode } : { drive: m.name, mode: "read-write" },
    ]),
  );
}

function mountsSafeForBase(mounts: Record<string, unknown> | undefined): boolean {
  if (mounts === undefined) return true;
  for (const raw of Object.keys(mounts)) {
    if (!raw.startsWith("/")) return false;
    const m = posix.normalize(raw).replace(/\/+$/u, "") || "/";
    if (!m.startsWith("/") || m === "/") return false;
    if (
      BASE_RUNTIME_PROTECTED_PATHS.some(
        (p) => p === m || p.startsWith(`${m}/`) || m.startsWith(`${p}/`),
      )
    ) {
      return false;
    }
  }
  return true;
}

function resolveTags(
  userTags: VercelCreateOptions["tags"],
  eveTags: Readonly<Record<string, string>>,
): Record<string, string> | undefined {
  const tags: Record<string, string> = { ...userTags, ...eveTags };
  const n = Object.keys(tags).length;
  if (n === 0) return undefined;
  if (n > VERCEL_SANDBOX_TAG_LIMIT) {
    throw new Error(
      `Vercel Sandbox supports at most ${VERCEL_SANDBOX_TAG_LIMIT} tags. ` +
        'eve reserves "agent", "channel", and "sessionId"; remove or consolidate custom tags.',
    );
  }
  return tags;
}

async function syncTags(
  sandbox: {
    readonly tags?: Record<string, string>;
    update(o: { tags: Record<string, string> }): Promise<unknown>;
  },
  tags: Record<string, string> | undefined,
): Promise<void> {
  if (tags === undefined) return;
  const cur = sandbox.tags ?? {};
  const entries = Object.entries(tags);
  if (Object.keys(cur).length === entries.length && entries.every(([k, v]) => cur[k] === v)) return;
  await sandbox.update({ tags });
}

function findInErrorChain(
  error: unknown,
  pred: (node: unknown, status: number | undefined) => boolean,
): boolean {
  const seen = new Set<unknown>();
  for (
    let cur = error;
    cur != null && !seen.has(cur);
    cur = isObject(cur) ? cur.cause : undefined
  ) {
    seen.add(cur);
    const status = !isObject(cur)
      ? undefined
      : typeof cur.status === "number"
        ? cur.status
        : typeof cur.statusCode === "number"
          ? cur.statusCode
          : isObject(cur.response) && typeof cur.response.status === "number"
            ? cur.response.status
            : undefined;
    if (pred(cur, status)) return true;
  }
  return false;
}

const hasStatus = (error: unknown, code: number) => findInErrorChain(error, (_, s) => s === code);
const isSnapshotNotFoundError = (error: unknown) =>
  findInErrorChain(
    error,
    (n, s) =>
      s === 410 &&
      isObject(n) &&
      isObject(n.json) &&
      isObject(n.json.error) &&
      n.json.error.code === "snapshot_not_found",
  );
const isNameConflictError = (error: unknown) =>
  findInErrorChain(error, (n, s) => {
    if (s === 409) return true;
    if (s !== 400 || !isObject(n)) return false;
    const body = isObject(n.json) && isObject(n.json.error) ? n.json.error : undefined;
    const text = [n.message, n.text, body?.message]
      .filter((p): p is string => typeof p === "string")
      .join("\n");
    return /\bsandbox with the name\b.*\balready exists\b/is.test(text);
  });

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const text = Reflect.get(error, "text");
  const json = Reflect.get(error, "json");
  const body =
    typeof text === "string" && text.length > 0
      ? text
      : json !== undefined
        ? JSON.stringify(json)
        : undefined;
  return body !== undefined ? `${error.message}: ${body}` : error.message;
}
