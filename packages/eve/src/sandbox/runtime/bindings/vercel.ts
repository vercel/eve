import {
  sandboxConnectionDisposal,
  withSandboxConnectionDisposal,
} from "#sandbox/runtime/connection-disposal.js";
import { randomBytes } from "node:crypto";
import { posix } from "node:path";

import type {
  SandboxNetworkPolicy,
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
} from "#sandbox/contracts/vercel-sandbox.js";
import type { VercelSandboxSession } from "#public/sandbox/vercel.js";
import {
  VERCEL_EVE_GIT_SANDBOX_IMAGE,
  VERCEL_EVE_SANDBOX_IMAGE,
} from "#sandbox/runtime/bindings/eve-image.js";
import {
  applyInitialVercelNetworkPolicy,
  createVercelNetworkPolicySetter,
  ensureVercelSandboxBaseRuntime,
  toVercelNetworkPolicy,
  withBaseSetupNetworkPolicy,
} from "#sandbox/runtime/bindings/vercel-base-runtime.js";
import {
  createVercelEveImageSandbox,
  type CreateVercelSandbox,
  type VercelSandboxCreateParams,
} from "#sandbox/runtime/bindings/vercel-create-sdk.js";
import { WORKSPACE_ROOT } from "#sandbox/workspace-types.js";
import {
  isVercelSandboxConnectionUnhealthyError,
  isVercelSandboxMissingError,
  isVercelSandboxNameConflictError,
  isVercelSnapshotNotFoundError,
  isVercelSnapshotUnavailableError,
  readVercelRateLimitRetryAfter,
  toVercelRateLimitRetryableError,
} from "#sandbox/runtime/bindings/vercel-errors.js";
import {
  deleteNamedVercelSandbox,
  deleteUnusableVercelSandbox,
  stopVercelSandbox,
} from "#sandbox/runtime/bindings/vercel-lifecycle.js";
import {
  getNamedVercelSandbox,
  isVercelSnapshotCreated,
} from "#sandbox/runtime/bindings/vercel-lookup.js";
import {
  errorMessage,
  ensureVercelSandboxTags,
  resolveVercelSandboxTags,
} from "#sandbox/runtime/bindings/vercel-options.js";
import { createVercelTimeout } from "#sandbox/runtime/bindings/vercel-timeout.js";
import { normalizeVercelReadStream } from "#sandbox/runtime/bindings/vercel-read-stream.js";
import type {
  VercelCreateOptions,
  VercelModule,
  VercelSandbox,
} from "#sandbox/runtime/bindings/vercel-sdk-types.js";
import { withToolSessionRetention } from "#sandbox/runtime/bindings/vercel-tool-sessions.js";
import {
  loginShellExecArgs,
  type ConnectionCommandOptions,
  withConnectionFastPaths,
} from "#sandbox/runtime/internal-shell.js";
import {
  adaptMultiplexedCommandToSandboxProcess,
  adaptStreamingCommandToSandboxProcess,
} from "#sandbox/runtime/multiplexed-command.js";
import { createSandboxProviderIdentity } from "#sandbox/runtime/provider-identity.js";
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

export type VercelSandboxExtensions = Pick<
  VercelSandboxSession,
  "getNetworkPolicy" | "getPortUrl" | "name" | "ports" | "setNetworkPolicy"
>;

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
    input.loadSandboxModule ?? (async () => await import("@vercel/sandbox"));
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

  return {
    async onSessionEnd(context, state, { signal }) {
      try {
        await retryVercelRateLimit(async () => {
          await deleteNamedVercelSandbox({
            createOptions,
            sandboxModule: await loadSandboxModule(),
            sandboxName: state?.sandboxName ?? vercelSessionName(context.session.id),
            signal,
          });
        }, signal);
      } catch (error) {
        throw toVercelRateLimitRetryableError(error) ?? error;
      }
    },
    async onSessionIdle(context, state, { signal }) {
      try {
        await retryVercelRateLimit(async () => {
          const sandbox = await getNamedVercelSandbox({
            createOptions: signal === undefined ? createOptions : { ...createOptions, signal },
            sandboxModule: await loadSandboxModule(),
            sandboxName: state?.sandboxName ?? vercelSessionName(context.session.id),
          });
          if (sandbox === null) return;
          await stopVercelSandbox(sandbox, signal);
        }, signal);
      } catch (error) {
        if (isVercelSandboxMissingError(error)) return;
        throw toVercelRateLimitRetryableError(error) ?? error;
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
        const snapshotId = await retryVercelRateLimit(() =>
          ensureTemplate({
            context,
            createOptions,
            createSandbox,
            loadSandboxModule,
            templateKey,
          }),
        );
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
      try {
        return await retryVercelRateLimit(async () => {
          const sandboxModule = await loadSandboxModule();
          const sandbox = await getNamedVercelSandbox({
            createOptions,
            sandboxModule,
            sandboxName: state.sandboxName,
          });
          if (sandbox === null) {
            throw new SandboxSessionGoneError(
              `Vercel sandbox session "${state.sandboxName}" no longer exists.`,
            );
          }
          const canSkipBaseSetup =
            sandbox.status === "running" &&
            usesEveBase &&
            prepared.snapshotId !== undefined &&
            sandbox.sourceSnapshotId === prepared.snapshotId &&
            mountsDoNotShadowBaseRuntime(sandbox.mounts) &&
            mountsDoNotShadowBaseRuntime(createOptions.mounts);
          if (!canSkipBaseSetup) {
            await ensureVercelSandboxBaseRuntime(sandbox);
          }
          const configuredPolicy = createOptions.networkPolicy as SandboxNetworkPolicy | undefined;
          const livePolicy = sandbox.networkPolicy as SandboxNetworkPolicy | undefined;
          const seedPolicy =
            configuredPolicy !== undefined &&
            livePolicy !== undefined &&
            redactedPolicyMatchesShape(livePolicy, configuredPolicy)
              ? configuredPolicy
              : undefined;
          return createVercelConnection(
            sandbox,
            { homeDir: usesEveBase ? VERCEL_EVE_SANDBOX_HOME_DIR : undefined },
            seedPolicy === undefined
              ? undefined
              : {
                  hasTrackedPolicy: true,
                  liveNetworkPolicy: seedPolicy,
                  ok: true,
                },
          );
        });
      } catch (error) {
        if (isVercelSnapshotNotFoundError(error)) {
          throw new SandboxSessionGoneError(
            `Vercel sandbox session "${state.sandboxName}" can no longer resume: its snapshot expired or was deleted.`,
          );
        }
        throw toVercelRateLimitRetryableError(error) ?? error;
      }
    },
    async start(context, options, artifact) {
      const sandboxName = vercelSessionName(context.session.id);
      const sandbox = await openSession(context, options, artifact, sandboxName);
      const initialNetworkPolicy =
        options?.networkPolicy ?? (createOptions.networkPolicy as SandboxNetworkPolicy | undefined);
      return {
        connection: createVercelConnection(
          sandbox,
          { homeDir: usesEveBase ? VERCEL_EVE_SANDBOX_HOME_DIR : undefined },
          initialNetworkPolicy === undefined
            ? undefined
            : {
                hasTrackedPolicy: true,
                liveNetworkPolicy: initialNetworkPolicy,
                ok: true,
              },
        ),
        state: { sandboxName, version: 3 },
      };
    },
    toolSessions: true,
  };

  async function openSession(
    context: SandboxSessionContext,
    options: Readonly<VercelSandboxRuntimeOptions> | undefined,
    artifactValue: SandboxJson,
    sandboxName: string,
  ): Promise<VercelSandbox> {
    const artifact = requirePreparedVercelTemplate(artifactValue);
    const { mounts, networkPolicy, ...runtimeOptions } = options ?? {};
    const toolSession = context.kind === "tool-session";
    const baseCreateOptions = {
      ...createOptions,
      ...runtimeOptions,
      env: { ...SANDBOX_AGENT_ENV, ...(runtimeOptions.env ?? createOptions.env) },
    };
    const authoredCreateOptions =
      networkPolicy === undefined
        ? baseCreateOptions
        : { ...baseCreateOptions, networkPolicy: toVercelNetworkPolicy(networkPolicy) };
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
      const session = await retryVercelRateLimit(async () =>
        ensureUsableSession({
          expired: toolSession ? isVercelSnapshotNotFoundError : isVercelSnapshotUnavailableError,
          inheritsBaseRuntime:
            artifact.snapshotId !== undefined &&
            mountsDoNotShadowBaseRuntime(
              ensureSessionInput.mounts ?? sessionCreateOptions.mounts,
            ) &&
            usesEveBase,
          input: ensureSessionInput,
          session: await ensureSession(ensureSessionInput),
        }),
      );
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

const MAX_INLINE_RATE_LIMIT_RETRIES = 3;
const MAX_INLINE_RATE_LIMIT_DELAY_MS = 5_000;
const MIN_INLINE_RATE_LIMIT_DELAY_MS = 250;
const INLINE_RATE_LIMIT_JITTER_MAX_MS = 500;

async function retryVercelRateLimit<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= MAX_INLINE_RATE_LIMIT_RETRIES || signal?.aborted === true) {
        throw error;
      }
      const retryAfter = readVercelRateLimitRetryAfter(error);
      if (retryAfter === undefined) throw error;
      const requestedDelayMs = retryAfter.getTime() - Date.now();
      if (requestedDelayMs <= 0 || requestedDelayMs > MAX_INLINE_RATE_LIMIT_DELAY_MS) throw error;
      const backoffMs = Math.min(
        MAX_INLINE_RATE_LIMIT_DELAY_MS,
        Math.max(MIN_INLINE_RATE_LIMIT_DELAY_MS, requestedDelayMs) * 2 ** attempt,
      );
      const jitterMs = Math.floor(Math.random() * INLINE_RATE_LIMIT_JITTER_MAX_MS);
      await delayWithSignal(backoffMs + jitterMs, signal);
    }
  }
}

async function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
    const usesEveBase =
      input.createOptions.source === undefined &&
      ((input.createOptions.image ?? VERCEL_EVE_SANDBOX_IMAGE) === VERCEL_EVE_SANDBOX_IMAGE ||
        input.createOptions.image === VERCEL_EVE_GIT_SANDBOX_IMAGE);
    const connection = createVercelConnection(sandbox, {
      homeDir: usesEveBase ? VERCEL_EVE_SANDBOX_HOME_DIR : undefined,
    });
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
    persistent: true,
    source: { snapshotId: input.snapshotId, type: "snapshot" },
  };
}

const VERCEL_SANDBOX_REUSE_MARGIN_MS = 15_000;

function isVercelSandboxReusable(sandbox: VercelSandbox): boolean {
  const session = sandbox.currentSession();
  if (session.status !== "running") return false;
  const startedAt = (session.startedAt ?? session.createdAt)?.getTime();
  if (startedAt === undefined || session.timeout === undefined) return true;
  return startedAt + session.timeout > Date.now() + VERCEL_SANDBOX_REUSE_MARGIN_MS;
}

const VERCEL_EVE_SANDBOX_HOME_DIR = "/home/vercel-sandbox";

function createVercelConnection(
  sandbox: VercelSandbox,
  options: { readonly homeDir?: string } = {},
  sharedState: {
    hasTrackedPolicy: boolean;
    liveNetworkPolicy: SandboxNetworkPolicy | undefined;
    ok: boolean;
  } = {
    hasTrackedPolicy: false,
    liveNetworkPolicy: undefined,
    ok: true,
  },
): SandboxConnection<VercelSandboxExtensions> {
  let timeout: ReturnType<typeof createVercelTimeout> | undefined;
  let disposed = false;
  let closing: Promise<void> | undefined;
  const noteError = (error: unknown, signal?: AbortSignal) => {
    if (!disposed && signal?.aborted !== true && isVercelSandboxConnectionUnhealthyError(error)) {
      sharedState.ok = false;
    }
  };
  const runTracked = async <T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    try {
      return await (await activeTimeout()).run(fn, signal);
    } catch (error) {
      noteError(error, signal);
      throw error;
    }
  };
  const activeTimeout = async () => {
    while (closing !== undefined) await closing;
    if (disposed)
      throw new Error(
        "This sandbox handle belongs to a finished execution scope. Call ctx.getSandbox() in the current scope.",
      );
    return (timeout ??= createVercelTimeout(sandbox));
  };
  const close = (stop = false): Promise<void> => {
    const next = Promise.resolve(closing)
      .catch(() => undefined)
      .then(async () => {
        const current = timeout;
        timeout = undefined;
        await current?.close();
        if (stop) await stopVercelSandbox(sandbox);
      })
      .finally(() => {
        if (closing === next) closing = undefined;
      });
    closing = next;
    return next;
  };
  const setNetworkPolicy = createVercelNetworkPolicySetter(sandbox);
  const connection: SandboxConnection<VercelSandboxExtensions> = {
    ...(options.homeDir !== undefined && { homeDir: options.homeDir }),
    extensions: {
      get ports(): readonly number[] {
        return (sandbox.routes ?? []).map((route) => route.port);
      },
      async getNetworkPolicy() {
        if (sharedState.hasTrackedPolicy) return sharedState.liveNetworkPolicy;
        return sandbox.networkPolicy as SandboxNetworkPolicy | undefined;
      },
      getPortUrl({ port, protocol }) {
        const url = sandbox.domain(port);
        return protocol === "http" ? url.replace(/^https:\/\//u, "http://") : url;
      },
      name: sandbox.name,
      setNetworkPolicy: (policy, policyOptions) =>
        runTracked(async () => {
          await setNetworkPolicy(policy, policyOptions);
          sharedState.hasTrackedPolicy = true;
          sharedState.liveNetworkPolicy = policy;
        }),
    },
    async readFile(readOptions) {
      const release = await (await activeTimeout()).acquire(readOptions.signal);
      try {
        return normalizeVercelReadStream(
          await sandbox.readFile({ path: readOptions.path }, { signal: readOptions.signal }),
          release,
          (error) => noteError(error, readOptions.signal),
        );
      } catch (error) {
        noteError(error, readOptions.signal);
        release();
        throw error;
      }
    },
    async removePath(removeOptions: SandboxRemovePathOptions) {
      await runTracked(
        () =>
          sandbox.fs.rm(removeOptions.path, {
            force: removeOptions.force,
            recursive: removeOptions.recursive,
            signal: removeOptions.signal,
          }),
        removeOptions.signal,
      );
    },
    async spawn(spawnOptions): Promise<SandboxProcess> {
      const release = await (await activeTimeout()).acquire(spawnOptions.signal);
      try {
        const command = await sandbox.runCommand({
          args: loginShellExecArgs(spawnOptions.command),
          cmd: "bash",
          cwd: spawnOptions.workingDirectory,
          detached: true,
          env: spawnOptions.env,
          signal: spawnOptions.signal,
          stdin: spawnOptions.stdin,
        });
        const finished = command.wait({ signal: spawnOptions.signal }).catch((error: unknown) => {
          noteError(error, spawnOptions.signal);
          throw error;
        });
        void finished.then(release, release);
        return adaptMultiplexedCommandToSandboxProcess({
          abortSignal: spawnOptions.signal,
          command: {
            async kill() {
              try {
                await command.kill();
              } catch (error) {
                noteError(error, spawnOptions.signal);
                throw error;
              } finally {
                release();
              }
            },
            logs: (opts) => command.logs(opts),
            wait: () => finished,
          },
          getOutput: (log) => log.stream,
          stdin: spawnOptions.stdin === true ? command : undefined,
        });
      } catch (error) {
        noteError(error, spawnOptions.signal);
        release();
        throw error;
      }
    },
    stop: () => close(true),
    async writeFiles(writeOptions: SandboxWriteFilesOptions) {
      if (writeOptions.files.length === 0) return;
      await runTracked(async () => {
        await sandbox.writeFiles(
          await resolveVercelWriteFiles(sandbox, writeOptions.files, writeOptions.signal),
          { signal: writeOptions.signal },
        );
      }, writeOptions.signal);
    },
  };
  const runSingleRequest = async (args: string[], cmdOptions: ConnectionCommandOptions) => {
    const release = await (await activeTimeout()).acquire(cmdOptions.signal);
    let startedCommand: { kill?(): PromiseLike<void> } | undefined;
    let done = false;
    let killed = false;
    const killOnAbort = () => {
      if (done || killed || startedCommand === undefined) return;
      killed = true;
      void Promise.resolve(startedCommand.kill?.()).catch(() => undefined);
    };
    cmdOptions.signal?.addEventListener("abort", killOnAbort, { once: true });
    try {
      const finished = await sandbox.runCommand({
        args,
        cmd: "bash",
        cwd: cmdOptions.workingDirectory,
        detached: false,
        env: cmdOptions.env,
        onStart(command) {
          startedCommand = command;
          if (cmdOptions.signal?.aborted) killOnAbort();
        },
        signal: cmdOptions.signal,
      });
      done = true;
      const [stdout, stderr] = await Promise.all([finished.stdout(), finished.stderr()]);
      return { exitCode: finished.exitCode, stderr, stdout };
    } catch (error) {
      if (cmdOptions.signal?.aborted && startedCommand !== undefined) {
        killOnAbort();
      }
      done = true;
      if (cmdOptions.signal?.aborted) throw cmdOptions.signal.reason;
      noteError(error, cmdOptions.signal);
      throw error;
    } finally {
      cmdOptions.signal?.removeEventListener("abort", killOnAbort);
      release();
    }
  };
  withConnectionFastPaths(connection, {
    runFast: (cmdOptions) =>
      runSingleRequest(["--noprofile", "--norc", "-c", cmdOptions.command], cmdOptions),
    runLogin: (cmdOptions) => runSingleRequest(loginShellExecArgs(cmdOptions.command), cmdOptions),
    async spawnBounded(cmdOptions) {
      const release = await (await activeTimeout()).acquire(cmdOptions.signal);
      try {
        return await adaptStreamingCommandToSandboxProcess({
          abortSignal: cmdOptions.signal,
          onRelease: release,
          start: async ({ onStart, stderr, stdout }) => {
            try {
              return await sandbox.runCommand({
                args: loginShellExecArgs(cmdOptions.command),
                cmd: "bash",
                cwd: cmdOptions.workingDirectory,
                detached: false,
                env: cmdOptions.env,
                onStart,
                signal: cmdOptions.signal,
                stderr,
                stdout,
              });
            } catch (error) {
              noteError(error, cmdOptions.signal);
              throw error;
            }
          },
        });
      } catch (error) {
        noteError(error, cmdOptions.signal);
        release();
        throw error;
      }
    },
    async writeCanonicalFiles(writeOptions: SandboxWriteFilesOptions) {
      if (writeOptions.files.length === 0) return;
      await runTracked(async () => {
        await sandbox.writeFiles(
          writeOptions.files.map((file) => ({ content: file.content, path: file.path })),
          { signal: writeOptions.signal },
        );
      }, writeOptions.signal);
    },
  });
  return withSandboxConnectionDisposal(
    connection,
    async () => {
      disposed = true;
      await close();
    },
    {
      isReusable: () => sharedState.ok && isVercelSandboxReusable(sandbox),
      reopen: () => createVercelConnection(sandbox, options, sharedState),
    },
  );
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

function policyShape(policy: SandboxNetworkPolicy): string | undefined {
  if (typeof policy === "string") return undefined;
  const allow = Reflect.get(policy, "allow");
  if (allow === null || typeof allow !== "object") return undefined;
  const entries = Object.entries(allow as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([host, rules]) => {
      const headerSets = Array.isArray(rules)
        ? rules
            .flatMap((rule) => {
              const transforms =
                rule !== null && typeof rule === "object"
                  ? Reflect.get(rule, "transform")
                  : undefined;
              return Array.isArray(transforms)
                ? transforms.map((t) => {
                    const headers =
                      t !== null && typeof t === "object" ? Reflect.get(t, "headers") : undefined;
                    return headers !== null && typeof headers === "object"
                      ? Object.keys(headers as Record<string, unknown>).sort()
                      : [];
                  })
                : [];
            })
            .filter((names) => names.length > 0)
        : [];
      return [host, headerSets];
    });
  return JSON.stringify(entries);
}

function redactedPolicyMatchesShape(
  live: SandboxNetworkPolicy,
  configured: SandboxNetworkPolicy,
): boolean {
  const liveShape = policyShape(live);
  const configuredShape = policyShape(configured);
  return liveShape !== undefined && liveShape === configuredShape;
}
