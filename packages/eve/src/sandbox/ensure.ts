import "#hosts/register-eve-host.js";

import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { ensureDevelopmentSandboxesPrepared } from "#sandbox/development-lazy-prewarm.js";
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
import {
  getRuntimeCompiledArtifactsSandboxAppRoot,
  readBundledCompiledArtifacts,
} from "#execution/session/runtime-artifacts-source.js";
import type { AgentSandboxTemplate } from "#execution/session/session-agent.js";
import { loadSandboxPreparedArtifact } from "#sandbox/prepared-artifacts.js";
import { owningSandboxDefinition, type RuntimeSandboxRegistry } from "#sandbox/registry.js";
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
  readonly ownsSandbox?: boolean;
  readonly pool?: SandboxConnectionPoolScope;
  readonly registry: RuntimeSandboxRegistry;
  readonly sessionId: string;
  readonly state: SandboxState | null;
  readonly shutdownTracking?: "call" | "none" | "session";
}

export interface EnsuredSandboxAccess extends SandboxAccess {
  readonly idleTimeoutMs: number | undefined;
  end(reason: SandboxSessionEndReason): Promise<void>;
  markUnhealthy?(): void;
  release(): Promise<void>;
  settle(): Promise<void>;
  stopIdle(options: { readonly signal: AbortSignal }): Promise<void>;
  wasTouched?(): boolean;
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
  let touched = false;
  let unhealthy = false;
  const captured = (): SandboxState =>
    running && idle !== undefined && recordedSandboxStopsIdle(idle.provider, persisted)
      ? { session: persisted, running: { idleTimeoutMs: idle.idleTimeoutMs } }
      : { session: persisted };
  if (registered === null) {
    return {
      async captureState() {
        return captured();
      },
      currentGeneration: () => null,
      async end() {},
      ensurePrepared() {},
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
      resolvedProviderName: () => undefined,
      sessionId: input.sessionId,
      async settle() {},
      async stop() {},
      async stopIdle() {},
      wasTouched: () => false,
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

  function providerContext(turnId: string): SandboxSessionContext {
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
      const started = await openSandbox(provider, context, result.connection, result.state);
      persisted = {
        generation: randomUUID(),
        providerName: provider.providerName,
        state: result.state,
        stateProtocolVersion: provider.stateProtocolVersion,
        ...(provider.rotateOnTemplateChange === true && {
          templateFingerprint: templateArtifactFingerprint(artifact),
        }),
      };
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
    context: SandboxSessionContext,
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
    let loadedArtifact: SandboxJson | undefined;
    if (provider.rotateOnTemplateChange === true && input.ownsSandbox !== false) {
      loadedArtifact = await loadArtifact(provider);
      const currentFingerprint = templateArtifactFingerprint(loadedArtifact);
      if (persisted.templateFingerprint === undefined) {
        persisted = { ...persisted, templateFingerprint: currentFingerprint };
        touched = true;
      } else if (persisted.templateFingerprint !== currentFingerprint) {
        discardPooled(provider);
        const recorded = await recordedProvider(provider);
        await recorded?.implementation
          .onSessionEnd(context, recorded.state, { reason: "expired" })
          .catch((error: unknown) => {
            log.warn("failed to delete rotated session sandbox before recreating it", {
              error,
              providerName: provider.providerName,
              sessionId: input.sessionId,
            });
          });
        throw new SandboxSessionGoneError(
          `Sandbox template changed for provider "${provider.providerName}"; rotating session onto the new template.`,
        );
      }
    }
    const cached = reusePooled ? input.pool?.pool.reopen(poolKey(provider, persisted)) : undefined;
    if (cached !== undefined) {
      opening = openSandbox(provider, context, cached, state).catch((error: unknown) => {
        opening = undefined;
        throw error;
      });
    } else {
      if (!reusePooled) discardPooled(provider);
      const artifact = loadedArtifact ?? (await loadArtifact(provider));
      const sessionState = persisted;
      opening = provider.implementation
        .resume(context, artifact, state)
        .then(async (connection) => {
          const started = await openSandbox(provider, context, connection, state);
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

  const lazyPreparations: ((sandbox: SandboxSession) => Promise<void>)[] = [];
  const completedLazyPreparations = new WeakMap<
    OpenedSandbox,
    Set<(sandbox: SandboxSession) => Promise<void>>
  >();
  let lazyQueue: Promise<void> = Promise.resolve();

  async function runLazyPreparations(target: OpenedSandbox): Promise<void> {
    if (lazyPreparations.length === 0) return;
    let done = completedLazyPreparations.get(target);
    if (done === undefined) {
      done = new Set();
      completedLazyPreparations.set(target, done);
    }
    const pending = lazyPreparations.filter((hook) => !done.has(hook));
    if (pending.length === 0) return;
    const run = async () => {
      for (const hook of pending) {
        if (done.has(hook)) continue;
        try {
          await hook(target.sandbox);
          done.add(hook);
        } catch {
          try {
            await hook(target.sandbox);
            done.add(hook);
          } catch (error) {
            log.warn("lazy sandbox preparation failed; it runs again on next access", {
              error,
              sessionId: input.sessionId,
            });
          }
        }
      }
    };
    const next = lazyQueue.then(run, run);
    lazyQueue = next;
    await next;
  }

  function requireOpened(): Promise<OpenedSandbox> {
    if (requiring !== undefined) return requiring;
    touched = true;
    running = true;
    requiring = resolveOpened().catch((error: unknown) => {
      requiring = undefined;
      throw error;
    });
    return requiring;
  }

  async function openSession(): Promise<RuntimeSandboxSession> {
    const current = await requireOpened();
    await runLazyPreparations(current);
    return current.sandbox;
  }

  function resolvedProviderName(): string | undefined {
    if (ownerDefinition.kind !== "independent") return undefined;
    const declared = ownerDefinition.environment.provider;
    if (declared !== "default") return declared;
    const persistedInner = readSelectedDefaultProvider(persisted?.state);
    if (persistedInner !== undefined) return persistedInner;
    const manifest =
      input.preparedArtifacts?.() ??
      (input.compiledArtifactsSource?.kind === "memory"
        ? input.compiledArtifactsSource.sandboxPreparedArtifacts
        : input.compiledArtifactsSource?.kind === "bundled"
          ? readBundledCompiledArtifacts()?.sandboxPreparedArtifacts
          : undefined);
    const entry = manifest?.entries.find((candidate) => candidate.nodeId === ownerNodeId);
    return readSelectedDefaultProvider(entry?.artifact) ?? declared;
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
    touched = true;
    persisted = null;
    running = false;
  }

  async function recordedProvider(provider: SandboxProviderRuntime) {
    const state =
      persisted?.providerName === provider.providerName &&
      persisted.stateProtocolVersion === provider.stateProtocolVersion
        ? snapshotValue(persisted.state)
        : null;
    return await resolveRecordedSandboxProvider(provider, state, () =>
      loadSandboxPreparedArtifact({
        compiledArtifactsSource: input.compiledArtifactsSource,
        nodeId: ownerNodeId,
        preparedArtifacts: input.preparedArtifacts,
        providerName: provider.providerName,
      }),
    );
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
      if (input.ownsSandbox === false) return;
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
      try {
        await recorded?.implementation.onSessionEnd(
          providerContext("sandbox-cleanup"),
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
      forgetSandbox(provider.providerName);
    },
    ensurePrepared(work) {
      lazyPreparations.push(work);
    },
    async get() {
      await preparations;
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
      const started = requiring === undefined;
      const pending = requireOpened();
      if (started) speculativeRequiring = pending;
      const current = await pending;
      await runLazyPreparations(current);
      return current.sandbox;
    },
    prepare(work) {
      enqueue(work === undefined ? openSession : () => work(openSession));
    },
    peek: () => opened?.sandbox ?? null,
    resolvedProviderName,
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
      touched = true;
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
      if (idle === undefined) return;
      touched = true;
      running = false;
      discardPooled(idle.provider);
      try {
        const recorded = await recordedProvider(idle.provider);
        await recorded?.implementation.onSessionIdle?.(
          providerContext("sandbox-idle"),
          recorded.state,
          {
            signal,
          },
        );
      } finally {
        discardPooled(idle.provider);
      }
    },
    wasTouched: () => touched,
  };

  async function openSandbox(
    provider: SandboxProviderRuntime,
    context: SandboxSessionContext,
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
          try {
            await provider.implementation.onSessionEnd(context, state, {
              signal: options?.signal,
              reason: "deleted",
            });
          } finally {
            emitSandboxLifecycle({
              kind: "stopped",
              reason: "deleted",
              sessionId: input.sessionId,
            });
          }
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
        try {
          await stopCompute();
        } finally {
          await close();
        }
      },
    };
    return current;
  }
}

function shared(run: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined;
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

function templateArtifactFingerprint(artifact: SandboxJson): string {
  return createHash("sha256").update(canonicalJson(artifact)).digest("hex").slice(0, 32);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function readSelectedDefaultProvider(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const provider = Reflect.get(value, "provider");
  return typeof provider === "string" && provider.length > 0 ? provider : undefined;
}
