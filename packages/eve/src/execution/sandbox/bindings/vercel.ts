import {
  sandboxConnectionDisposal,
  withSandboxConnectionDisposal,
} from "#execution/sandbox/connection-disposal.js";
import { randomBytes } from "node:crypto";
import { posix } from "node:path";

import type {
  SandboxProcess,
  SandboxRemovePathOptions,
  SandboxWriteFilesOptions,
} from "#public/sandbox/index.js";
import {
  SANDBOX_AGENT_ENV,
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxConnection,
  type SandboxJson,
  type SandboxPrepareContext,
  type SandboxProviderImplementation,
  type SandboxSessionContext,
} from "#public/sandbox/provider.js";
import type {
  VercelSandboxMountMode,
  VercelSandboxMounts,
  VercelSandboxRuntimeOptions,
} from "#public/sandbox/vercel-sandbox.js";
import type { VercelSandboxSession } from "#public/sandbox/vercel.js";
import {
  VERCEL_EVE_GIT_SANDBOX_IMAGE,
  VERCEL_EVE_SANDBOX_IMAGE,
} from "#execution/sandbox/bindings/eve-image.js";
import {
  applyInitialVercelNetworkPolicy,
  createVercelNetworkPolicySetter,
  ensureVercelSandboxBaseRuntime,
  toVercelNetworkPolicy,
  withBaseSetupNetworkPolicy,
} from "#execution/sandbox/bindings/vercel-base-runtime.js";
import {
  createVercelEveImageSandbox,
  type CreateVercelSandbox,
  type VercelSandboxCreateParams,
} from "#execution/sandbox/bindings/vercel-create-sdk.js";
import { WORKSPACE_ROOT } from "#runtime/workspace/types.js";
import {
  isVercelSandboxMissingError,
  isVercelSandboxNameConflictError,
  isVercelSnapshotNotFoundError,
  isVercelSnapshotUnavailableError,
  toVercelRateLimitRetryableError,
} from "#execution/sandbox/bindings/vercel-errors.js";
import {
  deleteNamedVercelSandbox,
  deleteUnusableVercelSandbox,
  stopVercelSandbox,
} from "#execution/sandbox/bindings/vercel-lifecycle.js";
import {
  getNamedVercelSandbox,
  isVercelSnapshotCreated,
} from "#execution/sandbox/bindings/vercel-lookup.js";
import {
  errorMessage,
  ensureVercelSandboxTags,
  resolveVercelSandboxTags,
} from "#execution/sandbox/bindings/vercel-options.js";
import { createVercelTimeout } from "#execution/sandbox/bindings/vercel-timeout.js";
import { normalizeVercelReadStream } from "#execution/sandbox/bindings/vercel-read-stream.js";
import type {
  VercelCreateOptions,
  VercelModule,
  VercelSandbox,
} from "#execution/sandbox/bindings/vercel-sdk-types.js";
import { withToolSessionRetention } from "#execution/sandbox/bindings/vercel-tool-sessions.js";
import {
  type ConnectionCommandOptions,
  withConnectionFastPaths,
} from "#execution/sandbox/internal-shell.js";
import {
  adaptMultiplexedCommandToSandboxProcess,
  adaptStreamingCommandToSandboxProcess,
} from "#execution/sandbox/multiplexed-command.js";
import { createSandboxProviderIdentity } from "#execution/sandbox/provider-identity.js";
import { isObject } from "#shared/guards.js";
import {
  invalidPreparedSandboxArtifactError,
  invalidSandboxSessionStateError,
} from "#shared/sandbox-recorded-data-error.js";

export type VercelSandboxPreparedArtifact = {
  readonly snapshotId?: string;
};

export type VercelSandboxSessionState = {
  readonly sandboxName: string;
  readonly version: 3;
};

export type VercelSandboxExtensions = Pick<VercelSandboxSession, "name" | "setNetworkPolicy">;

interface CreateVercelSandboxInput {
  readonly createSandbox?: CreateVercelSandbox;
  readonly createOptions?: VercelCreateOptions;
  readonly loadSandboxModule?: () => Promise<VercelModule>;
}

export function createVercelSandbox(
  input: CreateVercelSandboxInput = {},
): SandboxProviderImplementation<
  VercelSandboxRuntimeOptions,
  VercelSandboxPreparedArtifact,
  VercelSandboxSessionState,
  VercelSandboxExtensions
> {
  const loadSandboxModule =
    input.loadSandboxModule ?? (async () => await import("#compiled/@vercel/sandbox/index.js"));
  const createOptions: ResolvedVercelCreateOptions = {
    ...input.createOptions,
    env: { ...SANDBOX_AGENT_ENV, ...input.createOptions?.env },
    timeout: input.createOptions?.timeout ?? DEFAULT_SANDBOX_TIMEOUT_MS,
  };
  const createSandbox = input.createSandbox ?? createVercelEveImageSandbox;
  const image = createOptions.image ?? VERCEL_EVE_SANDBOX_IMAGE;
  const usesEveBase =
    createOptions.source === undefined &&
    (image === VERCEL_EVE_SANDBOX_IMAGE || image === VERCEL_EVE_GIT_SANDBOX_IMAGE);
  const warmSandboxes = new Map<
    string,
    { readonly cachedAtMs: number; readonly sandbox: VercelSandbox }
  >();
  const inFlightLookups = new Map<string, Set<{ invalidated: boolean }>>();
  const canSkipBaseSetup = (
    sandbox: VercelSandbox,
    prepared: VercelSandboxPreparedArtifact,
  ): boolean =>
    sandbox.status === "running" &&
    usesEveBase &&
    prepared.snapshotId !== undefined &&
    sandbox.sourceSnapshotId === prepared.snapshotId &&
    mountsDoNotShadowBaseRuntime(sandbox.mounts) &&
    mountsDoNotShadowBaseRuntime(createOptions.mounts);
  const forgetWarmSandbox = (sandboxName: string, sandbox?: VercelSandbox): void => {
    if (sandbox === undefined || warmSandboxes.get(sandboxName)?.sandbox === sandbox) {
      warmSandboxes.delete(sandboxName);
    }
    for (const pending of inFlightLookups.get(sandboxName) ?? []) {
      pending.invalidated = true;
    }
  };
  const trackWarmLookup = (sandboxName: string) => {
    const marker = { invalidated: false };
    let pending = inFlightLookups.get(sandboxName);
    if (pending === undefined) {
      pending = new Set();
      inFlightLookups.set(sandboxName, pending);
    }
    pending.add(marker);
    return {
      finish: () => {
        pending.delete(marker);
        if (pending.size === 0) inFlightLookups.delete(sandboxName);
      },
      marker,
    };
  };
  const rememberWarmSandbox = (
    sandboxName: string,
    sandbox: VercelSandbox,
    prepared: VercelSandboxPreparedArtifact,
    invalidated: boolean,
  ): void => {
    warmSandboxes.delete(sandboxName);
    if (invalidated || !canSkipBaseSetup(sandbox, prepared)) return;
    if (warmSandboxes.size >= MAX_WARM_SANDBOXES) {
      const oldest = warmSandboxes.keys().next().value;
      if (oldest !== undefined) warmSandboxes.delete(oldest);
    }
    warmSandboxes.set(sandboxName, { cachedAtMs: Date.now(), sandbox });
  };
  const takeWarmSandbox = (
    sandboxName: string,
    prepared: VercelSandboxPreparedArtifact,
  ): VercelSandbox | undefined => {
    const entry = warmSandboxes.get(sandboxName);
    if (entry === undefined) return undefined;
    const now = Date.now();
    const expiredByTtl = now - entry.cachedAtMs >= WARM_SANDBOX_TTL_MS;
    const nearExpiry =
      entry.sandbox.expiresAt !== undefined &&
      entry.sandbox.expiresAt.getTime() - now <= WARM_SANDBOX_EXPIRY_MARGIN_MS;
    if (expiredByTtl || nearExpiry || !canSkipBaseSetup(entry.sandbox, prepared)) {
      warmSandboxes.delete(sandboxName);
      return undefined;
    }
    warmSandboxes.delete(sandboxName);
    warmSandboxes.set(sandboxName, entry);
    return entry.sandbox;
  };
  const connectSandbox = (sandboxName: string, sandbox: VercelSandbox) =>
    createVercelConnection(sandbox, () => forgetWarmSandbox(sandboxName, sandbox));

  return {
    async onSessionEnd(context, state, { signal }) {
      const sandboxName = state?.sandboxName ?? vercelSessionName(context.session.id);
      forgetWarmSandbox(sandboxName);
      try {
        await deleteNamedVercelSandbox({
          createOptions,
          sandboxModule: await loadSandboxModule(),
          sandboxName,
          signal,
        });
      } catch (error) {
        throw toVercelRateLimitRetryableError(error) ?? error;
      } finally {
        forgetWarmSandbox(sandboxName);
      }
    },
    async onSessionIdle(context, state, { signal }) {
      const sandboxName = state?.sandboxName ?? vercelSessionName(context.session.id);
      forgetWarmSandbox(sandboxName);
      try {
        const sandbox = await getNamedVercelSandbox({
          createOptions: signal === undefined ? createOptions : { ...createOptions, signal },
          sandboxModule: await loadSandboxModule(),
          sandboxName,
        });
        if (sandbox === null) return;
        await stopVercelSandbox(sandbox, signal);
      } catch (error) {
        if (isVercelSandboxMissingError(error)) return;
        throw toVercelRateLimitRetryableError(error) ?? error;
      } finally {
        forgetWarmSandbox(sandboxName);
      }
    },
    async prepare(context) {
      if (context.isEmpty && createOptions.source === undefined) return {};
      try {
        const templateKey = `eve-sbx-tpl-vercel-${context
          .templateKey({
            createOptions: vercelIdentityOptions(createOptions),
            resolvedImage: createOptions.source === undefined ? image : undefined,
            version: 4,
          })
          .slice(0, 32)}`;
        const snapshotId = await ensureTemplate({
          context,
          createOptions,
          createSandbox,
          loadSandboxModule,
          templateKey,
        });
        return { snapshotId };
      } catch (error) {
        const message = `Failed to prepare Vercel sandbox snapshot: ${errorMessage(error)}`;
        throw (
          toVercelRateLimitRetryableError(error, message) ?? new Error(message, { cause: error })
        );
      }
    },
    async resume(_context, artifact, stateValue) {
      const prepared = requirePreparedVercelTemplate(artifact);
      const state = requireVercelSessionState(stateValue);
      const warm = takeWarmSandbox(state.sandboxName, prepared);
      if (warm !== undefined) {
        return connectSandbox(state.sandboxName, warm);
      }
      const lookup = trackWarmLookup(state.sandboxName);
      try {
        const sandboxModule = await loadSandboxModule();
        const sandbox = await getNamedVercelSandbox({
          createOptions,
          sandboxModule,
          sandboxName: state.sandboxName,
        });
        if (sandbox === null) {
          forgetWarmSandbox(state.sandboxName);
          throw new SandboxSessionGoneError(
            `Vercel sandbox session "${state.sandboxName}" no longer exists.`,
          );
        }
        if (!canSkipBaseSetup(sandbox, prepared)) {
          await ensureVercelSandboxBaseRuntime(sandbox);
        }
        rememberWarmSandbox(state.sandboxName, sandbox, prepared, lookup.marker.invalidated);
        return connectSandbox(state.sandboxName, sandbox);
      } catch (error) {
        if (isVercelSnapshotNotFoundError(error)) {
          forgetWarmSandbox(state.sandboxName);
          throw new SandboxSessionGoneError(
            `Vercel sandbox session "${state.sandboxName}" can no longer resume: its snapshot expired or was deleted.`,
          );
        }
        throw toVercelRateLimitRetryableError(error) ?? error;
      } finally {
        lookup.finish();
      }
    },
    async start(context, options, artifact) {
      const prepared = requirePreparedVercelTemplate(artifact);
      const sandboxName = vercelSessionName(context.session.id);
      forgetWarmSandbox(sandboxName);
      const lookup = trackWarmLookup(sandboxName);
      try {
        const sandbox = await openSession(context, options, prepared, sandboxName);
        rememberWarmSandbox(sandboxName, sandbox, prepared, lookup.marker.invalidated);
        return {
          connection: connectSandbox(sandboxName, sandbox),
          state: { sandboxName, version: 3 },
        };
      } finally {
        lookup.finish();
      }
    },
    toolSessions: true,
  };

  async function openSession(
    context: SandboxSessionContext,
    options: Readonly<VercelSandboxRuntimeOptions> | undefined,
    artifact: VercelSandboxPreparedArtifact,
    sandboxName: string,
  ): Promise<VercelSandbox> {
    const { mounts, networkPolicy, ...runtimeOptions } = options ?? {};
    const toolSession = context.kind === "tool-session";
    const authoredCreateOptions = {
      ...createOptions,
      ...runtimeOptions,
      ...(networkPolicy === undefined
        ? {}
        : { networkPolicy: toVercelNetworkPolicy(networkPolicy) }),
      env: { ...SANDBOX_AGENT_ENV, ...(runtimeOptions.env ?? createOptions.env) },
    };
    const sessionCreateOptions = toolSession
      ? withToolSessionRetention(authoredCreateOptions)
      : authoredCreateOptions;
    const tags = resolveVercelSandboxTags(sessionCreateOptions.tags, {
      sessionId: context.session.id,
    });
    const sandboxModule = await loadSandboxModule();
    const ensureSessionInput: EnsureSessionInput = {
      createOptions: sessionCreateOptions,
      createSandbox,
      mounts: mounts === undefined ? undefined : toVercelMounts(mounts),
      preferCreate: !toolSession,
      sandboxModule,
      sessionKey: sandboxName,
      snapshotId: artifact.snapshotId,
      tags,
    };
    try {
      const session = await ensureUsableSession({
        expired: toolSession ? isVercelSnapshotNotFoundError : isVercelSnapshotUnavailableError,
        inheritsBaseRuntime:
          artifact.snapshotId !== undefined &&
          mountsDoNotShadowBaseRuntime(ensureSessionInput.mounts ?? sessionCreateOptions.mounts) &&
          usesEveBase,
        input: ensureSessionInput,
        session: await ensureSession(ensureSessionInput),
      });
      return session.sandbox;
    } catch (error) {
      if (isVercelSnapshotUnavailableError(error) && artifact.snapshotId !== undefined) {
        throw new SandboxTemplateNotProvisionedError({
          providerName: "vercel",
          reason: "The Vercel Sandbox snapshot expired or was deleted.",
          templateKey: artifact.snapshotId,
        });
      }
      const message = `Failed to open Vercel sandbox session "${context.session.id}": ${errorMessage(error)}`;
      throw toVercelRateLimitRetryableError(error, message) ?? new Error(message, { cause: error });
    }
  }
}

function vercelSessionName(sessionId: string): string {
  return `eve-sbx-vercel-${createSandboxProviderIdentity({ sessionId, version: 2 }).slice(0, 32)}`;
}

function vercelIdentityOptions(options: object | undefined): object | undefined {
  if (options === undefined) return undefined;
  const excluded = new Set(["fetch", "projectId", "signal", "teamId", "token"]);
  return Object.fromEntries(Object.entries(options).filter(([key]) => !excluded.has(key)));
}

function requireVercelSessionState(state: SandboxJson): VercelSandboxSessionState {
  if (!isObject(state) || state.version !== 3 || typeof state.sandboxName !== "string") {
    throw invalidSandboxSessionStateError("Vercel sandbox");
  }
  return { sandboxName: state.sandboxName, version: 3 };
}

function requirePreparedVercelTemplate(artifact: SandboxJson): VercelSandboxPreparedArtifact {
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
    Object.entries(mounts).map(([path, mount]) => [
      path,
      "mode" in mount
        ? { drive: mount.drive, mode: mount.mode }
        : { drive: mount.name, mode: "read-write" },
    ]),
  );
}

type ResolvedVercelCreateOptions = VercelCreateOptions & { readonly timeout: number };

interface EnsureTemplateInput {
  readonly context: SandboxPrepareContext;
  readonly createOptions: ResolvedVercelCreateOptions;
  readonly createSandbox: CreateVercelSandbox;
  readonly loadSandboxModule: () => Promise<VercelModule>;
  readonly templateKey: string;
}

async function ensureTemplate(input: EnsureTemplateInput): Promise<string> {
  const sandboxModule = await input.loadSandboxModule();
  const pointer = await getNamedVercelSandbox({
    createOptions: input.createOptions,
    sandboxModule,
    sandboxName: input.templateKey,
  });
  const publishedSnapshotId = pointer?.sourceSnapshotId;
  if (
    publishedSnapshotId !== undefined &&
    (await isVercelSnapshotCreated({
      createOptions: input.createOptions,
      sandboxModule,
      snapshotId: publishedSnapshotId,
    }))
  ) {
    input.context.log("reusing prepared sandbox template");
    return publishedSnapshotId;
  }

  const snapshotId = await prepareTemplateSnapshot(input, sandboxModule);
  await publishTemplatePointer(input, sandboxModule, pointer, snapshotId).catch(
    (error: unknown) => {
      input.context.log(`could not publish sandbox template: ${errorMessage(error)}`);
    },
  );
  return snapshotId;
}

async function prepareTemplateSnapshot(
  input: EnsureTemplateInput,
  sandboxModule: VercelModule,
): Promise<string> {
  const sandbox = await input.createSandbox({
    sandboxModule,
    createOptions: withBaseSetupNetworkPolicy({
      ...input.createOptions,
      name: `${input.templateKey}-${randomBytes(4).toString("hex")}`,
      persistent: false,
    }),
  });
  try {
    input.context.log("preparing base runtime inside sandbox");
    await ensureVercelSandboxBaseRuntime(sandbox);
    await applyInitialVercelNetworkPolicy(sandbox, input.createOptions.networkPolicy);
    const connection = createVercelConnection(sandbox);
    try {
      await input.context.populate(connection);
    } finally {
      await sandboxConnectionDisposal(connection)?.();
    }
    await ensureVercelSandboxBaseRuntime(sandbox);
    return (await sandbox.snapshot()).snapshotId;
  } finally {
    await sandbox.delete().catch((error: unknown) => {
      input.context.log(`could not delete sandbox ${sandbox.name}: ${errorMessage(error)}`);
    });
  }
}

async function publishTemplatePointer(
  input: EnsureTemplateInput,
  sandboxModule: VercelModule,
  stalePointer: VercelSandbox | null,
  snapshotId: string,
): Promise<void> {
  if (stalePointer !== null) {
    try {
      await stalePointer.delete();
    } catch (error) {
      if (!isVercelSandboxMissingError(error)) throw error;
    }
  }
  const {
    credentials: _credentials,
    image: _image,
    runtime: _runtime,
    source: _source,
    ...createOptions
  } = input.createOptions;
  let pointer: VercelSandbox;
  try {
    pointer = await input.createSandbox({
      sandboxModule,
      createOptions: {
        ...createOptions,
        name: input.templateKey,
        persistent: false,
        source: { snapshotId, type: "snapshot" },
      },
    });
  } catch (error) {
    if (isVercelSandboxNameConflictError(error)) return;
    throw error;
  }
  await stopVercelSandbox(pointer);
}

interface EnsureSessionInput {
  readonly createOptions: VercelCreateOptions;
  readonly createSandbox: CreateVercelSandbox;
  readonly mounts?: ReturnType<typeof toVercelMounts>;
  readonly preferCreate?: boolean;
  readonly sandboxModule: VercelModule;
  readonly sessionKey: string;
  readonly snapshotId?: string;
  readonly tags: Record<string, string> | undefined;
}

interface VercelSandboxSessionCreateResult {
  readonly created: boolean;
  readonly sandbox: VercelSandbox;
}

async function ensureUsableSession(input: {
  readonly expired: (error: unknown) => boolean;
  readonly inheritsBaseRuntime: boolean;
  readonly input: EnsureSessionInput;
  readonly session: VercelSandboxSessionCreateResult;
}): Promise<VercelSandboxSessionCreateResult> {
  const ensureBaseRuntime = async (session: VercelSandboxSessionCreateResult) => {
    if (session.created && input.inheritsBaseRuntime) return;
    await ensureVercelSandboxBaseRuntime(session.sandbox);
  };
  try {
    await ensureBaseRuntime(input.session);
    return input.session;
  } catch (error) {
    if (input.session.created || !input.expired(error)) {
      throw error;
    }
  }

  try {
    await deleteUnusableVercelSandbox({
      createOptions: input.input.createOptions,
      sandboxModule: input.input.sandboxModule,
      sandboxName: input.session.sandbox.name,
    });
  } catch (error) {
    if (!isVercelSandboxMissingError(error)) throw error;
  }
  const replacement = await ensureSession(input.input);
  await ensureBaseRuntime(replacement);
  return replacement;
}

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

function normalizeMountPath(path: string): string {
  const normalized = posix.normalize(path);
  const trimmed = normalized.replace(/\/+$/u, "");
  return trimmed.length === 0 ? "/" : trimmed;
}

function mountsDoNotShadowBaseRuntime(mounts: Record<string, unknown> | undefined): boolean {
  if (mounts === undefined) return true;
  for (const rawPath of Object.keys(mounts)) {
    if (!rawPath.startsWith("/")) return false;
    const mountPath = normalizeMountPath(rawPath);
    if (!mountPath.startsWith("/") || mountPath === "/") return false;
    for (const protectedPath of BASE_RUNTIME_PROTECTED_PATHS) {
      if (
        protectedPath === mountPath ||
        protectedPath.startsWith(`${mountPath}/`) ||
        mountPath.startsWith(`${protectedPath}/`)
      ) {
        return false;
      }
    }
  }
  return true;
}

async function ensureSession(input: EnsureSessionInput): Promise<VercelSandboxSessionCreateResult> {
  const sandboxName = input.sessionKey;
  if (input.preferCreate !== true) {
    const existing = await getNamedVercelSandbox({
      createOptions: input.createOptions,
      sandboxModule: input.sandboxModule,
      sandboxName,
    });

    if (existing !== null) {
      await ensureVercelSandboxTags(existing, input.tags);
      return { created: false, sandbox: existing };
    }
  }

  const createParams = createSessionCreateParams(input, sandboxName);
  if (input.tags !== undefined) {
    createParams.tags = input.tags;
  }

  try {
    return {
      created: true,
      sandbox: await input.createSandbox({
        createOptions: createParams,
        sandboxModule: input.sandboxModule,
      }),
    };
  } catch (error) {
    if (input.preferCreate !== true && !isVercelSandboxNameConflictError(error)) throw error;
    const winner = await getNamedVercelSandbox({ ...input, sandboxName }).catch(() => null);
    if (winner === null) throw error;
    await ensureVercelSandboxTags(winner, input.tags);
    return { created: false, sandbox: winner };
  }
}

function createSessionCreateParams(
  input: EnsureSessionInput,
  sandboxName: string,
): VercelSandboxCreateParams {
  const createOptions: VercelCreateOptions = { ...input.createOptions };
  if (input.mounts !== undefined) createOptions.mounts = input.mounts;
  if (input.snapshotId === undefined) {
    return {
      ...createOptions,
      name: sandboxName,
      onResume: ensureVercelSandboxBaseRuntime,
      persistent: true,
    };
  }

  const {
    image: _image,
    runtime: _runtime,
    source: _source,
    ...baseSessionCreateOptions
  } = createOptions;

  return {
    ...baseSessionCreateOptions,
    name: sandboxName,
    onResume: ensureVercelSandboxBaseRuntime,
    persistent: true,
    source: { snapshotId: input.snapshotId, type: "snapshot" },
  };
}

const WARM_SANDBOX_TTL_MS = 60_000;
const WARM_SANDBOX_EXPIRY_MARGIN_MS = 60_000;
const MAX_WARM_SANDBOXES = 64;

function createVercelConnection(
  sandbox: VercelSandbox,
  onEvict?: () => void,
): SandboxConnection<VercelSandboxExtensions> {
  let timeout: ReturnType<typeof createVercelTimeout> | undefined;
  let disposed = false;
  let closing: Promise<void> | undefined;
  const evictIfLive = (signal?: AbortSignal) => {
    if (!signal?.aborted) onEvict?.();
  };
  const run = async <T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> =>
    (await activeTimeout()).run(async () => {
      try {
        return await operation();
      } catch (error) {
        evictIfLive(signal);
        throw error;
      }
    }, signal);
  const activeTimeout = async () => {
    while (closing !== undefined) await closing;
    if (disposed)
      throw new Error(
        "This sandbox handle belongs to a finished execution scope. Call ctx.getSandbox() in the current scope.",
      );
    return (timeout ??= createVercelTimeout(sandbox));
  };
  const close = (stop = false): Promise<void> => {
    if (stop) onEvict?.();
    const next = Promise.resolve(closing)
      .catch(() => undefined)
      .then(async () => {
        const current = timeout;
        timeout = undefined;
        await current?.close();
        if (stop) {
          try {
            await stopVercelSandbox(sandbox);
          } finally {
            onEvict?.();
          }
        }
      })
      .finally(() => {
        if (closing === next) closing = undefined;
      });
    closing = next;
    return next;
  };
  const setNetworkPolicy = createVercelNetworkPolicySetter(sandbox);
  const connection: SandboxConnection<VercelSandboxExtensions> = {
    extensions: {
      name: sandbox.name,
      setNetworkPolicy: async (policy, options) => run(() => setNetworkPolicy(policy, options)),
    },
    async readFile(options) {
      const release = await (await activeTimeout()).acquire(options.signal);
      try {
        const stream = await sandbox.readFile({ path: options.path }, { signal: options.signal });
        if (stream === null) evictIfLive(options.signal);
        return normalizeVercelReadStream(stream, release, () => evictIfLive(options.signal));
      } catch (error) {
        evictIfLive(options.signal);
        release();
        throw error;
      }
    },
    async removePath(options: SandboxRemovePathOptions) {
      await run(
        () =>
          sandbox.fs.rm(options.path, {
            force: options.force,
            recursive: options.recursive,
            signal: options.signal,
          }),
        options.signal,
      );
    },
    async spawn(options): Promise<SandboxProcess> {
      const release = await (await activeTimeout()).acquire(options.signal);
      try {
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
        void finished.then(release, () => {
          evictIfLive(options.signal);
          release();
        });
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
          getOutput: (log) => log.stream,
          stdin: options.stdin === true ? command : undefined,
        });
      } catch (error) {
        evictIfLive(options.signal);
        release();
        throw error;
      }
    },
    stop: () => close(true),
    async writeFiles(options: SandboxWriteFilesOptions) {
      if (options.files.length === 0) return;
      await run(async () => {
        await sandbox.writeFiles(
          await resolveVercelWriteFiles(sandbox, options.files, options.signal),
          { signal: options.signal },
        );
      }, options.signal);
    },
  };
  const runSingleRequest = async (args: string[], options: ConnectionCommandOptions) => {
    const release = await (await activeTimeout()).acquire(options.signal);
    let startedCommand: { kill?(): PromiseLike<void> } | undefined;
    let done = false;
    let killed = false;
    const killOnAbort = () => {
      if (done || killed || startedCommand === undefined) return;
      killed = true;
      void Promise.resolve(startedCommand.kill?.()).catch(() => undefined);
    };
    options.signal?.addEventListener("abort", killOnAbort, { once: true });
    try {
      const finished = await sandbox.runCommand({
        args,
        cmd: "bash",
        cwd: options.workingDirectory,
        detached: false,
        env: options.env,
        onStart(command) {
          startedCommand = command;
          if (options.signal?.aborted) killOnAbort();
        },
        signal: options.signal,
      });
      done = true;
      const [stdout, stderr] = await Promise.all([finished.stdout(), finished.stderr()]);
      return { exitCode: finished.exitCode, stderr, stdout };
    } catch (error) {
      if (options.signal?.aborted && startedCommand !== undefined) {
        killOnAbort();
      }
      done = true;
      if (options.signal?.aborted) throw options.signal.reason;
      onEvict?.();
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", killOnAbort);
      release();
    }
  };
  withConnectionFastPaths(connection, {
    runFast: (options) =>
      runSingleRequest(["--noprofile", "--norc", "-c", options.command], options),
    runLogin: (options) => runSingleRequest(["-lc", options.command], options),
    async spawnBounded(options) {
      const release = await (await activeTimeout()).acquire(options.signal);
      try {
        return await adaptStreamingCommandToSandboxProcess({
          abortSignal: options.signal,
          onRelease: release,
          start: ({ onStart, stderr, stdout }) =>
            sandbox
              .runCommand({
                args: ["-lc", options.command],
                cmd: "bash",
                cwd: options.workingDirectory,
                detached: false,
                env: options.env,
                onStart,
                signal: options.signal,
                stderr,
                stdout,
              })
              .catch((error: unknown) => {
                evictIfLive(options.signal);
                throw error;
              }),
        });
      } catch (error) {
        evictIfLive(options.signal);
        release();
        throw error;
      }
    },
  });
  return withSandboxConnectionDisposal(connection, async () => {
    disposed = true;
    await close();
  });
}

const REALPATH_ARGUMENT_BYTES = 64 * 1024;

async function resolveVercelWriteFiles(
  sandbox: VercelSandbox,
  files: SandboxWriteFilesOptions["files"],
  signal?: AbortSignal,
): Promise<{ content: Uint8Array; path: string }[]> {
  const paths: string[] = [];
  let batch: string[] = [];
  let batchBytes = 0;
  for (const file of files) {
    const bytes = Buffer.byteLength(file.path) + 1;
    if (batch.length > 0 && batchBytes + bytes > REALPATH_ARGUMENT_BYTES) {
      paths.push(...(await resolveVercelPaths(sandbox, batch, signal)));
      batch = [];
      batchBytes = 0;
    }
    batch.push(file.path);
    batchBytes += bytes;
  }
  paths.push(...(await resolveVercelPaths(sandbox, batch, signal)));
  return files.map((file, index) => {
    const path = paths[index];
    if (path === undefined || !path.startsWith("/")) {
      throw new Error(`Failed to resolve Vercel Sandbox write path: ${file.path}`);
    }
    return { content: file.content, path };
  });
}

async function resolveVercelPaths(
  sandbox: VercelSandbox,
  paths: readonly string[],
  signal?: AbortSignal,
): Promise<string[]> {
  const result = await sandbox.runCommand({
    args: ["-m", "-z", "--", ...paths],
    cmd: "realpath",
    signal,
  });
  if (result.exitCode !== 0) {
    const stderr = (await result.stderr()).trim();
    throw new Error(`Failed to resolve Vercel Sandbox write paths with realpath: ${stderr}`);
  }
  const resolved = (await result.stdout()).split("\0").slice(0, -1);
  if (resolved.length !== paths.length) {
    throw new Error(
      `Failed to resolve Vercel Sandbox write paths: realpath printed ${resolved.length} paths for ${paths.length} files.`,
    );
  }
  return resolved;
}

const DEFAULT_SANDBOX_TIMEOUT_MS = 30 * 60 * 1_000;
