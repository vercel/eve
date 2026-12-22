import "#runtime/register-eve-host.js";

import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { ensureDevelopmentSandboxesPrepared } from "#runtime/sandbox/development-lazy-prewarm.js";
import { isEveDevEnvironment } from "#internal/application/dev-environment.js";
import { createLogger } from "#context/logging.js";
import { contextStorage } from "#context/container.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import { withRuntimeSandboxLifecycle } from "#sandbox/runtime/lifecycle-proxy.js";
import {
  trackActiveSandboxConnection,
  untrackActiveSandboxConnection,
} from "#sandbox/runtime/active-connections.js";
import { sandboxConnectionDisposal } from "#sandbox/runtime/connection-disposal.js";
import type {
  SandboxConnectionPoolKey,
  SandboxConnectionPoolScope,
} from "#sandbox/runtime/connection-pool.js";
import { createConnectionSession } from "#sandbox/runtime/session.js";
import { emitSandboxLifecycle } from "#sandbox/runtime/lifecycle.js";
import { isToolSessionId } from "#execution/tool-session/id.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";
import { snapshotValue } from "#shared/value-delta.js";
import { getRuntimeCompiledArtifactsSandboxAppRoot } from "#runtime/compiled-artifacts-source.js";
import type { AgentSandboxTemplate } from "#runtime/sessions/session-agent.js";
import { loadSandboxPreparedArtifact } from "#runtime/sandbox/prepared-artifacts.js";
import type {
  SandboxStopReason,
  SandboxStoppedData,
  SandboxUsage,
} from "#protocol/session-events/families/sandbox.js";
import { owningSandboxDefinition, type RuntimeSandboxRegistry } from "#runtime/sandbox/registry.js";
import type {
  SandboxConnection,
  SandboxJson,
  SandboxProviderRuntime,
  SandboxSessionContext,
} from "#sandbox/provider.js";
import {
  recordedSandboxStopsIdle,
  resolvePersistedSandboxSessionState,
  resolveRecordedSandboxProvider,
  type SandboxAccess,
  type SandboxSessionEndReason,
  type SandboxSessionState,
  type SandboxState,
} from "#sandbox/state.js";
import {
  getSandboxEnvironmentRuntime,
  runWithSandboxConstructorRuntime,
} from "#context/sandbox-environment.js";
import { isSandboxPreparedArtifact, type SandboxDeleteOptions } from "#shared/sandbox-provider.js";
import type { RuntimeSandboxSession, SandboxSession } from "#shared/sandbox-session.js";
import { SandboxSessionGoneError } from "#shared/sandbox-session-gone-error.js";
import { SandboxTemplateNotProvisionedError } from "#shared/sandbox-template-error.js";
import { ToolSessionSandboxUnsupportedError } from "#shared/sandbox-tool-session-error.js";

interface EnsureSandboxAccessInput extends AgentSandboxTemplate {
  readonly nodeId: string;
  readonly onStopped?: (data: SandboxStoppedData) => void;
  readonly ownsSandbox?: boolean;
  readonly pool?: SandboxConnectionPoolScope;
  readonly registry: RuntimeSandboxRegistry;
  readonly sessionId: string;
  readonly state: SandboxState | null;
  readonly shutdownTracking?: "call" | "none" | "session";
}

export interface EnsuredSandboxAccess extends SandboxAccess {
  readonly idleTimeoutMs: number | undefined;
  end(reason: SandboxSessionEndReason): Promise<readonly SandboxStoppedData[]>;
  markUnhealthy?(): void;
  release(): Promise<void>;
  settle(): Promise<void>;
  stopIdle(options: { readonly signal: AbortSignal }): Promise<SandboxStoppedData | undefined>;
}

interface OpenedSandbox {
  readonly closable: boolean;
  readonly providerName: string;
  readonly sandbox: RuntimeSandboxSession;
  close(): Promise<void>;
  delete(options?: SandboxDeleteOptions): Promise<void>;
  stop(): Promise<void>;
}

const pendingSandboxStarts = new Map<string, Promise<SandboxSessionState | null>>();

const log = createLogger("execution.sandbox");

function idleStop(
  registry: RuntimeSandboxRegistry,
  sessionId: string,
): { readonly idleTimeoutMs: number; readonly provider: SandboxProviderRuntime } | undefined {
  const registered = registry.sandbox;
  if (registered === null || isToolSessionId(sessionId)) return undefined;
  const owner = owningSandboxDefinition(registered);
  if (owner.kind !== "independent") return undefined;
  const provider = getSandboxEnvironmentRuntime(owner.environment);
  const { idleTimeoutMs } = provider;
  if (provider.implementation.onSessionIdle === undefined || idleTimeoutMs === false)
    return undefined;
  return { idleTimeoutMs, provider };
}

export function sandboxIdleTimeoutMs(
  registry: RuntimeSandboxRegistry,
  sessionId: string,
  recorded?: SandboxSessionState | null,
): number | undefined {
  const stop = idleStop(registry, sessionId);
  if (stop === undefined || !recordedSandboxStopsIdle(stop.provider, recorded)) return undefined;
  return stop.idleTimeoutMs;
}

export async function ensureSandboxAccess(
  input: EnsureSandboxAccessInput,
): Promise<EnsuredSandboxAccess> {
  const registered = input.registry.sandbox;
  const persistedOwner = registered === null ? undefined : owningSandboxDefinition(registered);
  let persisted = resolvePersistedSandboxSessionState(
    input.state?.session,
    persistedOwner?.kind === "independent"
      ? getSandboxEnvironmentRuntime(persistedOwner.environment)
      : undefined,
  );
  const disposals = new Set<() => Promise<void>>();
  let opened: OpenedSandbox | undefined;
  let stopped: OpenedSandbox | undefined;
  let opening: Promise<OpenedSandbox> | undefined;
  let requiring: Promise<OpenedSandbox> | undefined;
  let speculativeRequiring: Promise<OpenedSandbox> | undefined;
  const tracking = input.shutdownTracking ?? "session";
  const appRoot =
    input.appRoot ??
    (input.compiledArtifactsSource !== undefined
      ? getRuntimeCompiledArtifactsSandboxAppRoot(input.compiledArtifactsSource)
      : undefined) ??
    process.cwd();
  const idle = input.ownsSandbox === false ? undefined : idleStop(input.registry, input.sessionId);
  const idleTimeoutMs = idle?.idleTimeoutMs;
  const wasRunning = input.state?.running !== undefined;
  let running = wasRunning;
  let lastReportedSessionId = input.state?.lastReportedSessionId;
  let pendingStopReason = input.state?.pendingStopReason;
  let unhealthy = false;
  let ended = false;
  const canReportUsage = input.ownsSandbox !== false && !isToolSessionId(input.sessionId);
  const acceptUsage = (
    providerName: string,
    reason: SandboxStopReason,
    usage: SandboxUsage | void,
  ): SandboxStoppedData | undefined => {
    if (!canReportUsage || !isNonEmptySandboxUsage(usage)) return undefined;
    pendingStopReason = undefined;
    if (
      usage.providerSessionId !== undefined &&
      usage.providerSessionId === lastReportedSessionId
    ) {
      return undefined;
    }
    if (usage.providerSessionId !== undefined) {
      lastReportedSessionId = usage.providerSessionId;
    }
    return { provider: providerName, reason, usage };
  };
  const emitUsage = (
    providerName: string,
    reason: SandboxStopReason,
    usage: SandboxUsage | void,
  ): SandboxStoppedData | undefined => {
    const data = acceptUsage(providerName, reason, usage);
    if (data !== undefined) input.onStopped?.(data);
    return data;
  };
  const captured = (): SandboxState => {
    const metadata = {
      ...(lastReportedSessionId !== undefined && { lastReportedSessionId }),
      ...(pendingStopReason !== undefined && { pendingStopReason }),
    };
    return running && idle !== undefined && recordedSandboxStopsIdle(idle.provider, persisted)
      ? { ...metadata, running: { idleTimeoutMs: idle.idleTimeoutMs }, session: persisted }
      : { ...metadata, session: persisted };
  };
  if (registered === null) {
    return {
      async captureState() {
        return captured();
      },
      currentGeneration: () => null,
      async end() {
        return [];
      },
      idleTimeoutMs,
      async get() {
        return null;
      },
      async open() {
        return null;
      },
      peek: () => null,
      prepare() {},
      async release() {},
      sessionId: input.sessionId,
      async settle() {},
      async stop() {},
      async stopIdle() {
        return undefined;
      },
    };
  }
  const ownerDefinition = owningSandboxDefinition(registered);
  const ownerNodeId = registered.inheritance?.nodeId ?? input.nodeId;

  async function disposeConnections(): Promise<void> {
    const pending = [...disposals];
    disposals.clear();
    await Promise.all(pending.map((dispose) => dispose()));
  }

  function poolKey(
    provider: SandboxProviderRuntime,
    sessionState: SandboxSessionState,
  ): SandboxConnectionPoolKey {
    return {
      authScope: input.pool!.authScope,
      ownerNodeId,
      persisted: sessionState,
      provider,
      sessionId: input.sessionId,
    };
  }

  function discardPooled(provider: SandboxProviderRuntime): void {
    input.pool?.pool.discardSession({ ownerNodeId, provider, sessionId: input.sessionId });
  }

  function providerContext(
    turnId: string,
    resolvedProviderName?: string,
    onReported?: (data: SandboxStoppedData) => void,
  ): SandboxSessionContext {
    const activeSession =
      contextStorage.getStore() === undefined
        ? {
            auth: { current: null, initiator: null },
            id: input.sessionId,
            turn: { id: turnId, sequence: 0 },
          }
        : buildCallbackContext().session;
    return {
      kind: isToolSessionId(input.sessionId) ? "tool-session" : "session",
      ...(resolvedProviderName !== undefined && {
        reportStoppedUsage: (usage: SandboxUsage, reason?: SandboxStopReason) => {
          const resolvedReason = reason ?? pendingStopReason ?? "stopped";
          if (onReported !== undefined) {
            const data = acceptUsage(resolvedProviderName, resolvedReason, usage);
            if (data !== undefined) onReported(data);
          } else {
            emitUsage(resolvedProviderName, resolvedReason, usage);
          }
        },
      }),
      resolveProjectPath: (path) => resolve(appRoot, path),
      session: { ...activeSession, id: input.sessionId },
      storagePath: resolveSandboxCacheDirectory(appRoot),
    };
  }

  function activeDefinition() {
    if (ownerDefinition.kind !== "independent")
      throw new Error(
        `Sandbox "${ownerDefinition.logicalPath}" uses defineParentSandbox(), but this agent has no parent sandbox to share. ` +
          "Only a declared subagent can share its parent's sandbox. Give this agent its own sandbox with defineSandbox() and an exported environment.",
      );
    return ownerDefinition;
  }

  async function loadArtifact(provider: SandboxProviderRuntime) {
    const artifact = await loadSandboxPreparedArtifact({
      compiledArtifactsSource: input.compiledArtifactsSource,
      nodeId: ownerNodeId,
      preparedArtifacts: input.preparedArtifacts,
      providerName: provider.providerName,
    });
    if (artifact === undefined) {
      throw new SandboxTemplateNotProvisionedError({
        nodeId: ownerNodeId,
        providerName: provider.providerName,
      });
    }
    return artifact;
  }

  async function open(
    provider: SandboxProviderRuntime,
    options: object | undefined,
    environment: object,
    context: SandboxSessionContext,
  ): Promise<RuntimeSandboxSession> {
    if (opening !== undefined)
      throw new Error(
        "A sandbox definition can open only one sandbox. Call `environment.open()` once in the defineSandbox() selector and return that sandbox.",
      );
    const definition = activeDefinition();
    if (environment !== definition.environment)
      throw new Error(
        `Sandbox "${definition.logicalPath}" opened an environment other than the one it exports as \`environment\`. ` +
          "Call `open()` on the exported environment. A selector cannot open an environment created inside the selector or exported by another sandbox file.",
      );
    if (provider !== getSandboxEnvironmentRuntime(definition.environment))
      throw new Error(`Sandbox "${definition.logicalPath}" selected a different provider.`);
    if (persisted !== null) {
      throw new Error(
        `Sandbox "${definition.logicalPath}" already opened this session's sandbox. ` +
          "Call `environment.open()` once in the defineSandbox() selector and return that sandbox.",
      );
    }

    const artifact = await loadArtifact(provider);
    const start = async () => {
      const result = await provider.implementation.start(context, options, artifact);
      if (!isSandboxPreparedArtifact(result.state)) {
        throw new Error(
          `Sandbox provider "${provider.providerName}" returned non-serializable session state.`,
        );
      }
      const resolved = await recordedProviderForState(provider, result.state);
      const started = await openSandbox(
        provider,
        resolved?.providerName ?? provider.providerName,
        result.connection,
        result.state,
      );
      persisted = {
        generation: randomUUID(),
        providerName: provider.providerName,
        state: result.state,
        stateProtocolVersion: provider.stateProtocolVersion,
      };
      pendingStopReason = undefined;
      input.pool?.pool.remember(poolKey(provider, persisted), result.connection);
      return started;
    };
    opening = start().catch((error: unknown) => {
      opening = undefined;
      throw error;
    });
    opened = await opening;
    return opened.sandbox;
  }

  async function resumePersisted(
    _context: SandboxSessionContext,
    reusePooled = idle === undefined || wasRunning,
  ) {
    if (persisted === null) throw new Error("Sandbox session state is missing.");
    const provider = getSandboxEnvironmentRuntime(activeDefinition().environment);
    if (persisted.providerName !== provider.providerName) {
      throw new SandboxSessionGoneError(
        `This session's sandbox was created by provider "${persisted.providerName}", but the agent now selects provider "${provider.providerName}". ` +
          "eve cannot move a sandbox between providers, so the session continues in a fresh sandbox without the old sandbox's files.",
      );
    }
    if (persisted.stateProtocolVersion !== provider.stateProtocolVersion) {
      throw new SandboxSessionGoneError(
        `Sandbox session state protocol ${persisted.stateProtocolVersion} is incompatible with provider "${provider.providerName}" protocol ${provider.stateProtocolVersion}.`,
      );
    }
    const state = snapshotValue(persisted.state);
    const resolved = await recordedProvider(provider);
    const effectiveProviderName = resolved?.providerName ?? provider.providerName;
    const resumeContext = providerContext("sandbox-initialization", effectiveProviderName);
    const cached = reusePooled ? input.pool?.pool.reopen(poolKey(provider, persisted)) : undefined;
    if (cached !== undefined) {
      opening = openSandbox(provider, effectiveProviderName, cached, state)
        .then((started) => {
          pendingStopReason = undefined;
          return started;
        })
        .catch((error: unknown) => {
          opening = undefined;
          throw error;
        });
    } else {
      if (!reusePooled) discardPooled(provider);
      const artifact = await loadArtifact(provider);
      const sessionState = persisted;
      opening = provider.implementation
        .resume(resumeContext, artifact, state)
        .then(async (connection) => {
          const started = await openSandbox(provider, effectiveProviderName, connection, state);
          pendingStopReason = undefined;
          input.pool?.pool.remember(poolKey(provider, sessionState), connection);
          return started;
        })
        .catch((error: unknown) => {
          opening = undefined;
          throw error;
        });
    }
    opened = await opening;
    track(opened);
    return opened;
  }

  async function resolveOpened(): Promise<OpenedSandbox> {
    const definition = activeDefinition();
    const provider = getSandboxEnvironmentRuntime(definition.environment);
    const context = providerContext("sandbox-initialization");
    if (context.kind === "tool-session" && provider.implementation.toolSessions !== true) {
      throw new ToolSessionSandboxUnsupportedError(provider.providerName);
    }
    if (input.prepareSandboxes !== undefined) {
      await input.prepareSandboxes();
    } else if (isEveDevEnvironment() && input.compiledArtifactsSource?.kind === "disk") {
      await ensureDevelopmentSandboxesPrepared({
        compiledArtifactsSource: input.compiledArtifactsSource,
        nodeId: ownerNodeId,
        providerName: provider.providerName,
      });
    }

    if (persisted !== null) {
      try {
        return await resumePersisted(context);
      } catch (error) {
        if (!SandboxSessionGoneError.is(error)) throw error;
        log.warn("session sandbox is gone, starting a fresh one", {
          error,
          providerName: persisted.providerName,
          sessionId: input.sessionId,
        });
        emitSandboxLifecycle({ kind: "recreated", sessionId: input.sessionId });
        persisted = null;
        pendingStopReason = undefined;
      }
    }

    const startKey = [appRoot, ownerNodeId, input.sessionId].join("\0");
    let concurrentStart = pendingSandboxStarts.get(startKey);
    while (concurrentStart !== undefined) {
      persisted = await concurrentStart;
      if (persisted !== null) return await resumePersisted(context, true);
      concurrentStart = pendingSandboxStarts.get(startKey);
    }

    const starting = startOpened(context);
    const sharedStart = starting.then(
      () => persisted,
      () => null,
    );
    pendingSandboxStarts.set(startKey, sharedStart);
    try {
      return await starting;
    } finally {
      if (pendingSandboxStarts.get(startKey) === sharedStart) {
        pendingSandboxStarts.delete(startKey);
      }
    }
  }

  async function startOpened(context: SandboxSessionContext) {
    const definition = activeDefinition();
    try {
      const selected = await runWithSandboxConstructorRuntime(
        {
          open: ({ environment, options, provider }) =>
            open(provider, options, environment, context),
        },
        async () => definition.selector({ session: context.session }),
      );
      if (opened === undefined || selected !== opened.sandbox) {
        throw new Error(`Sandbox "${definition.logicalPath}" must return the sandbox it opens.`);
      }
    } catch (error) {
      discardPooled(getSandboxEnvironmentRuntime(definition.environment));
      await disposeConnections().catch(() => undefined);
      await opened?.close().catch(() => undefined);
      opened = undefined;
      opening = undefined;
      persisted = null;
      throw error;
    }
    track(opened);
    return opened;
  }

  function requireOpened(): Promise<OpenedSandbox> {
    if (requiring !== undefined) return requiring;
    running = true;
    requiring = resolveOpened().catch((error: unknown) => {
      requiring = undefined;
      throw error;
    });
    return requiring;
  }

  async function openSession(): Promise<RuntimeSandboxSession> {
    return (await requireOpened()).sandbox;
  }

  let preparations: Promise<void> = Promise.resolve();

  function enqueue(job: () => Promise<unknown>): void {
    const report = (error: unknown) => {
      log.warn("background sandbox preparation failed; it runs again when it is needed", {
        error,
        sessionId: input.sessionId,
      });
    };
    preparations = preparations.then(async () => {
      try {
        await job();
      } catch {
        await job().catch(report);
      }
    });
  }

  function track(current: OpenedSandbox) {
    if (tracking === "none") return;
    trackActiveSandboxConnection({
      connection: current,
      providerName: current.providerName,
      sessionId: input.sessionId,
    });
  }

  function forgetOpened() {
    const current = opened;
    opened = undefined;
    opening = undefined;
    requiring = undefined;
    speculativeRequiring = undefined;
    return current;
  }

  function forgetSandbox(providerName: string) {
    forgetOpened();
    stopped = undefined;
    untrackActiveSandboxConnection({ providerName, sessionId: input.sessionId });
    persisted = null;
    running = false;
    pendingStopReason = undefined;
  }

  async function recordedProviderForState(
    provider: SandboxProviderRuntime,
    state: SandboxJson | null,
  ) {
    return await resolveRecordedSandboxProvider(provider, state, () =>
      loadSandboxPreparedArtifact({
        compiledArtifactsSource: input.compiledArtifactsSource,
        nodeId: ownerNodeId,
        preparedArtifacts: input.preparedArtifacts,
        providerName: provider.providerName,
      }),
    );
  }

  async function recordedProvider(provider: SandboxProviderRuntime) {
    const state =
      persisted?.providerName === provider.providerName &&
      persisted.stateProtocolVersion === provider.stateProtocolVersion
        ? snapshotValue(persisted.state)
        : null;
    return await recordedProviderForState(provider, state);
  }

  return {
    environment: ownerDefinition.kind === "independent" ? ownerDefinition.environment : undefined,
    idleTimeoutMs,
    sessionId: input.sessionId,
    async captureState() {
      if (opening !== undefined) await opening;
      return captured();
    },
    currentGeneration() {
      if (persisted === null || ownerDefinition.kind !== "independent") return null;
      const provider = getSandboxEnvironmentRuntime(ownerDefinition.environment);
      if (
        persisted.providerName !== provider.providerName ||
        persisted.stateProtocolVersion !== provider.stateProtocolVersion
      ) {
        return null;
      }
      return persisted.generation ?? "";
    },
    async delete(deleteOptions) {
      if (input.ownsSandbox === false)
        throw new Error("Only the owning session can delete this sandbox.");
      await preparations;
      const current = await requireOpened();
      await disposeConnections();
      await current.delete(deleteOptions);
      forgetSandbox(current.providerName);
    },
    async end(reason: SandboxSessionEndReason) {
      if (input.ownsSandbox === false) return [];
      unhealthy = true;
      await preparations;
      if (requiring !== undefined) await requiring.catch(() => undefined);
      await disposeConnections();
      await opened?.close().catch((error: unknown) => {
        log.warn("failed to close a sandbox connection at session end", {
          error,
          sessionId: input.sessionId,
        });
      });
      const provider = getSandboxEnvironmentRuntime(activeDefinition().environment);
      discardPooled(provider);
      const recorded = await recordedProvider(provider);
      const effectiveProviderName = recorded?.providerName ?? provider.providerName;
      const stoppedRuns: SandboxStoppedData[] = [];
      let usage: SandboxUsage | void;
      try {
        usage = await recorded?.implementation.onSessionEnd(
          providerContext("sandbox-cleanup", effectiveProviderName, (data) => {
            stoppedRuns.push(data);
          }),
          recorded.state,
          {
            reason,
          },
        );
      } finally {
        emitSandboxLifecycle({
          kind: "stopped",
          reason: "session-end",
          sessionId: input.sessionId,
        });
      }
      const accepted = acceptUsage(effectiveProviderName, "session-end", usage);
      if (accepted !== undefined) stoppedRuns.push(accepted);
      ended = true;
      forgetSandbox(provider.providerName);
      return stoppedRuns;
    },
    async get() {
      if (ended) return null;
      await preparations;
      if (ended) return null;
      const joined = requiring;
      try {
        return await openSession();
      } catch (error) {
        if (joined !== undefined && joined === speculativeRequiring) {
          return await openSession();
        }
        throw error;
      }
    },
    markUnhealthy() {
      unhealthy = true;
    },
    async open() {
      if (ended) return null;
      const started = requiring === undefined;
      const pending = requireOpened();
      if (started) speculativeRequiring = pending;
      return (await pending).sandbox;
    },
    prepare(work) {
      enqueue(work === undefined ? requireOpened : () => work(openSession));
    },
    peek: () => opened?.sandbox ?? null,
    async settle() {
      await preparations;
    },
    async release() {
      await preparations;
      if (requiring !== undefined) await requiring.catch(() => undefined);
      await disposeConnections();
      const current = forgetOpened();
      if (input.pool !== undefined && ownerDefinition.kind === "independent") {
        const provider = getSandboxEnvironmentRuntime(ownerDefinition.environment);
        if (unhealthy) discardPooled(provider);
        else if (current !== undefined && persisted !== null) {
          input.pool.pool.touch(poolKey(provider, persisted));
        }
      }
      if (stopped !== undefined && tracking !== "session") {
        untrackActiveSandboxConnection({
          connection: stopped,
          providerName: stopped.providerName,
          sessionId: input.sessionId,
        });
        stopped = undefined;
      }
      if (current === undefined || (tracking === "session" && !current.closable)) return;
      untrackActiveSandboxConnection({
        connection: current,
        providerName: current.providerName,
        sessionId: input.sessionId,
      });
      await current.close();
    },
    async stop() {
      unhealthy = true;
      await preparations;
      const current = await requireOpened();
      await current.stop();
      running = false;
      forgetOpened();
      if (!current.closable) {
        stopped = current;
        return;
      }
      untrackActiveSandboxConnection({
        connection: current,
        providerName: current.providerName,
        sessionId: input.sessionId,
      });
    },
    async stopIdle({ signal }) {
      if (idle === undefined) return undefined;
      discardPooled(idle.provider);
      try {
        const recorded = await recordedProvider(idle.provider);
        const usage = await recorded?.implementation.onSessionIdle?.(
          providerContext("sandbox-idle"),
          recorded.state,
          {
            signal,
          },
        );
        const accepted = acceptUsage(
          recorded?.providerName ?? idle.provider.providerName,
          "idle",
          usage,
        );
        if (canReportUsage && accepted === undefined && !isNonEmptySandboxUsage(usage)) {
          pendingStopReason = "idle";
        }
        return accepted;
      } finally {
        running = false;
        await disposeConnections().catch(() => undefined);
        await opened?.close().catch(() => undefined);
        forgetOpened();
        discardPooled(idle.provider);
      }
    },
  };

  async function openSandbox(
    provider: SandboxProviderRuntime,
    effectiveProviderName: string,
    connection: SandboxConnection<object>,
    state: SandboxJson,
  ): Promise<OpenedSandbox> {
    const dispose = sandboxConnectionDisposal(connection);
    let session: SandboxSession;
    try {
      session = createConnectionSession(connection, input.sessionId);
    } catch (error) {
      await dispose?.().catch(() => undefined);
      await connection.close?.().catch((closeError: unknown) => {
        log.warn("failed to close a sandbox connection eve could not use", {
          error: closeError,
          sessionId: input.sessionId,
        });
      });
      throw error;
    }
    if (dispose !== undefined) disposals.add(dispose);
    const stopCompute = shared(() => connection.stop());
    const close = once(async () => await connection.close?.());
    const current: OpenedSandbox = {
      closable: connection.close !== undefined,
      close,
      async delete(options) {
        unhealthy = true;
        discardPooled(provider);
        try {
          await dispose?.();
          await close();
        } finally {
          let usage: SandboxUsage | void;
          try {
            usage = await provider.implementation.onSessionEnd(
              providerContext("sandbox-cleanup", effectiveProviderName),
              state,
              {
                signal: options?.signal,
                reason: "deleted",
              },
            );
          } finally {
            emitSandboxLifecycle({
              kind: "stopped",
              reason: "deleted",
              sessionId: input.sessionId,
            });
          }
          emitUsage(effectiveProviderName, "deleted", usage);
          pendingStopReason = undefined;
        }
      },
      providerName: provider.providerName,
      sandbox: withRuntimeSandboxLifecycle(
        session,
        (options) => current.delete(options),
        () => current.stop(),
      ),
      async stop() {
        unhealthy = true;
        discardPooled(provider);
        let usage: SandboxUsage | void;
        try {
          usage = await stopCompute();
        } finally {
          await close();
        }
        const emitted = emitUsage(effectiveProviderName, "requested", usage);
        if (canReportUsage && emitted === undefined && !isNonEmptySandboxUsage(usage)) {
          pendingStopReason = "requested";
        }
      },
    };
    return current;
  }
}

function isNonEmptySandboxUsage(usage: SandboxUsage | void): usage is SandboxUsage {
  if (usage === undefined || usage === null || typeof usage !== "object") return false;
  return (
    usage.durationMs !== undefined ||
    usage.activeCpuMs !== undefined ||
    usage.vcpus !== undefined ||
    usage.memoryMb !== undefined ||
    usage.region !== undefined ||
    usage.networkIngressBytes !== undefined ||
    usage.networkEgressBytes !== undefined
  );
}

function shared<T>(run: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined;
  return () =>
    (running ??= run().finally(() => {
      running = undefined;
    }));
}

function once(run: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined;
  return () =>
    (running ??= run().catch((error: unknown) => {
      running = undefined;
      throw error;
    }));
}
