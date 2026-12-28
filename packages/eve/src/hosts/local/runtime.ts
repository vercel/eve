import type {
  DeliverHookPayload,
  RunHandle,
  RunInput,
  Runtime,
  SessionCommand,
  SessionCommandResult,
} from "#channel/types.js";
import { withoutActiveContextScope } from "#context/container.js";
import { readRemoteChildBinding } from "#execution/child-binding.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { cancelWorkflowWork } from "#execution/tools/workflow/cancel-work.js";
import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import {
  hasSessionLineStore,
  registerHost,
  registerInProcessRemoteBinding,
  registerInProcessRun,
  registerSessionLineStore,
  resumeRoutedHook,
  resumeRoutedSessionInbox,
  type DurableHost,
  type SignInCallbacks,
} from "#execution/hosts.js";
import { prepareInitialEntry, type SessionRuntimeConfig } from "#execution/initial-entry.js";
import { sandboxConnectionPool } from "#sandbox/runtime/connection-pool.js";
import { isRunExpired } from "#shared/run-errors.js";
import {
  activeCommandResult,
  identifyCommand,
  inactiveCommandResult,
} from "#execution/session-commands.js";
import {
  readSessionActiveTurn,
  readSessionEventHistory,
  readSessionEventStream,
  readSessionRecordHistory,
  readSessionRecords,
  readSessionStreamTailIndex,
  readSessionStreamTailInfo,
} from "#execution/session-event-stream.js";
import {
  logicalSessionInboxToken,
  sessionCommandHookToken,
} from "#shared/session-inbox-address.js";
import type { SessionInboxPayload } from "#execution/session-inbox/inbox.js";
import type { WorkflowEntryInput } from "#execution/session/entry-input.js";
import { bootInitialOwner } from "#execution/session/owner-boot.js";
import { runPreparedSession, type SessionHost } from "#execution/session/program.js";
import { refreshChannelStatus } from "#execution/session/status-keepalive-step.js";
import { turnStepOn } from "#execution/session/turn-step.js";
import { applyRunMessagesOn } from "#hosts/workflow/tools/apply-run-messages.js";
import { buildOutOfBandDataLineBytes } from "#harness/session-machine/data.js";
import type { WorkflowToolRunMessageBatch } from "#execution/tools/workflow/messages.js";
import {
  SESSION_AGENT_ATTRIBUTE,
  scopeContinuationToken,
  scopeRuntimeContinuations,
  unscopeContinuationToken,
} from "#execution/request-agent.js";
import { buildInvocationAttributes } from "#execution/invocation/metadata.js";
import {
  SESSION_MEMBERS_ATTRIBUTE,
  sessionAddressAttributes,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import { mcpClientPool } from "#connections/runtime/mcp-client-pool.js";
import { mcpToolCatalogCache } from "#connections/runtime/mcp-tool-catalog-cache.js";
import type { CodeUpgradePort } from "#context/core-host.js";
import { harnessObserverContext } from "#definitions/harness/context.js";
import { evaluateCodeUpgrade } from "#definitions/harness/stack.js";
import { deserializeContext } from "#execution/session/serialize-context.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { readCodeUpgradeState } from "#kernel/upgrade.js";
import { forgetSessionLive } from "#definitions/cached-slot.js";
import { writeAgentReference } from "#execution/session/session-agent-key.js";
import { holdSessionAgent, type SessionAgent } from "#execution/session/session-agent.js";
import { isHookNotFound } from "#shared/run-errors.js";
import { createUlid } from "#shared/ulid.js";
import { createLocalActor, type DeliveryScheduler } from "./actor.js";
import { createInProcessRuns, type WorkflowFunction } from "./runs.js";
import { createInProcessToolStubs } from "./tool-stubs.js";

export interface LocalStep {
  readonly name: string;
  readonly sessionId: string;
  readonly signal?: AbortSignal;
}

export interface StepHost {
  cross<T>(value: T): Promise<T>;
  run<I, T>(
    step: LocalStep,
    input: I,
    sessionWritable: WritableStream<Uint8Array>,
    body: (input: I, sessionWritable: WritableStream<Uint8Array>) => Promise<T>,
  ): Promise<T>;
  attempt(): number | undefined;
  readonly deliveries?: DeliveryScheduler;
}

export interface LocalAgentRevision {
  readonly agent: SessionAgent;
  readonly revision: string;
}

export interface LocalRuntimeOptions {
  readonly agentSource?: () => LocalAgentRevision;
  readonly callbackBaseUrl?: string;
  readonly disposeGraceMs?: number;
  readonly now?: () => number;
  readonly storage?: SessionStorage;
  readonly stepHost?: StepHost;
}

export interface LocalRuntime extends Runtime {
  settled(sessionId: string): Promise<void>;
  holds(token: string): boolean;
  stepsRunning(sessionId: string): number;
  idle(): Promise<void>;
  startEntry(entry: WorkflowEntryInput): Promise<{ readonly sessionId: string }>;
  registerWorkflow(workflowId: string, body: WorkflowFunction): void;
  dispose(): Promise<void>;
}

const unavailable = (what: string): never => {
  throw new Error(
    `${what} needs a deployment, which an in-process session doesn't have. Run the agent with \`eve dev\` or deploy it.`,
  );
};
const NO_STEP_RUNTIME = new Proxy({} as Runtime, {
  get: (_t, prop) =>
    prop === "then" ? undefined : async () => unavailable(`Runtime.${String(prop)}`),
});
const deliverRouted: DurableHost["deliver"] = async (to, payload) => {
  if ("hook" in to) return await resumeRoutedHook(to.hook, payload);
  if ("session" in to)
    return await resumeRoutedSessionInbox(to.session, payload as DeliverHookPayload);
  await resumeRoutedHook(to.signIn, payload).catch((e) => {
    if (!isHookNotFound(e)) throw e;
  });
};

export function createLocalRuntime(
  config: SessionRuntimeConfig,
  options: LocalRuntimeOptions = {},
): LocalRuntime {
  const { stepHost } = options;
  const now = options.now ?? Date.now;
  const cross = stepHost?.cross ?? (async <T>(value: T) => value);
  const actor = createLocalActor({
    cross,
    disposeGraceMs: options.disposeGraceMs,
    deliveries: stepHost?.deliveries,
    now,
  });
  const { mailbox, timers } = actor;
  const lines = createStoredLineStore(options.storage ?? createMemoryStorage());
  const expirations = new Map<string, () => Promise<void>>();
  const expireSoon = (sessionId: string) => {
    let inFlight: Promise<void> | undefined;
    const expire = () =>
      (inFlight ??= lines.expire(sessionId).then(
        () => void expirations.delete(sessionId),
        (error: unknown) => {
          inFlight = undefined;
          throw error;
        },
      ));
    expirations.set(sessionId, expire);
    timers.schedule(now() + 50, () => void expire().catch(() => {}));
  };
  const toolStubs = createInProcessToolStubs();
  const streams = new Set<string>();
  let disposed = false;
  const holdStream = (sessionId: string) => {
    streams.add(sessionId);
    actor.onDispose(registerSessionLineStore(sessionId, lines));
  };
  const adoptStored = async (sessionId: string) => {
    if (options.storage === undefined || disposed || streams.has(sessionId)) return;
    if ((await lines.has(sessionId)) && !hasSessionLineStore(sessionId)) holdStream(sessionId);
  };
  const runtimes = new Map<string, LocalRuntime>();
  const agentRuntimes = new WeakMap<SessionAgent, LocalRuntime>();

  const deliverCommand = async <TCommand extends SessionCommand>(
    token: string,
    command: TCommand,
  ): Promise<SessionCommandResult<TCommand>> => {
    const identified = identifyCommand(command);
    if (identified.kind === "emit-data") {
      const owner = mailbox.holder(token);
      if (owner === undefined) return inactiveCommandResult(identified);
      let tail = -1;
      try {
        tail = await lines.tail(owner);
      } catch (error) {
        if (isRunExpired(error)) return inactiveCommandResult(identified);
      }
      if (tail >= 0) {
        return (await lines.appendActive(owner, buildOutOfBandDataLineBytes(identified.data)))
          ? activeCommandResult(identified, owner)
          : inactiveCommandResult(identified);
      }
    }
    const delivery = await mailbox.deliver(token, identified);
    if (delivery?.kind !== "delivered") return inactiveCommandResult(identified);
    if (identified.kind === "reset") await actor.settled(delivery.owner);
    return activeCommandResult(identified, delivery.owner);
  };
  const dispatchSession: Runtime["dispatchSession"] = ({ command, sessionId }) =>
    deliverCommand(sessionCommandHookToken(sessionId), command);

  const callbackBaseUrl = options.callbackBaseUrl?.replace(/\/$/, "");
  const runs = createInProcessRuns({
    callbackBaseUrl,
    dispatchSession,
    mailbox,
    runtimeFor: (child) => runtimeFor(child),
    cross,
    timers,
    toolStubs,
  });
  const signInCallbacks: SignInCallbacks | undefined =
    callbackBaseUrl === undefined ? undefined : { callbackBaseUrl, deliver: deliverRouted };
  const runTurnStep = turnStepOn({
    createRuntime: () => NO_STEP_RUNTIME,
    ...(options.agentSource !== undefined && {
      observedRevision: () => options.agentSource!().revision,
    }),
    setAttributes: async () => {},
    startWorkflowRun: runs.startRun,
    toolStubs,
    ...signInCallbacks,
  });
  const applyMessages = applyRunMessagesOn({
    recordRemoteBinding:
      callbackBaseUrl === undefined
        ? async () => unavailable("A remote agent")
        : async (parentId, b) => registerInProcessRemoteBinding(parentId, b.childSessionId, b),
    stopLate: runs.stopLate,
  });
  const sessionHost: SessionHost = {
    toolStubs,
    applyRunMessages: (i) => actor.working(() => applyMessages(i)),
    cancelWork: (i) => actor.working(() => withSessionStateDelta(i, cancelWorkflowWork)),
    refreshChannelStatus: (i) => actor.working(() => refreshChannelStatus(i)),
    runTurnStep: ({ abortSignal, sessionWritable, steeringSignal, ...data }) =>
      actor.working(async () => {
        const { sessionId } = data.sessionState;
        const step = (input: typeof data, writable: WritableStream<Uint8Array>) =>
          runTurnStep({ ...input, abortSignal, sessionWritable: writable, steeringSignal });
        try {
          return await actor.trackStep(sessionId, () =>
            stepHost === undefined
              ? step(data, sessionWritable)
              : stepHost.run(
                  { name: "turnStep", sessionId, ...(abortSignal && { signal: abortSignal }) },
                  data,
                  sessionWritable,
                  step,
                ),
          );
        } finally {
          await mailbox.heard();
        }
      }),
    until: timers.until,
  };

  actor.onDispose(
    registerHost({
      deliver: async (token, payload) =>
        (await mailbox.deliver(logicalSessionInboxToken(token) ?? token, payload))?.kind,
      runEnded: runs.runEnded,
      cancelRun: runs.cancelRun,
      ...(stepHost && { stepAttempt: () => stepHost.attempt() }),
      signInCallbacks: (sessionId) => (actor.isRunning(sessionId) ? signInCallbacks : undefined),
    }),
  );

  const dispose = () => {
    disposed = true;
    return actor.dispose({
      onBeforeClose: () => runs.stopAll("The in-process host is stopping."),
      onDrainTimeout: async (ids) => {
        await Promise.all(
          ids.map((id) =>
            actor
              .deliverRaw(
                sessionCommandHookToken(id),
                identifyCommand({ deliveryId: `in-process-dispose:${id}`, kind: "reset" }),
              )
              .catch(() => {}),
          ),
        );
      },
      onAfterClose: async () => {
        try {
          await Promise.all([...expirations.values()].map((expire) => expire()));
        } finally {
          await mcpClientPool.closeIdle();
          sandboxConnectionPool.clear();
          mcpToolCatalogCache.clear();
        }
      },
    });
  };

  const scopeSessionAgent = (sessionId: string, agent: SessionAgent): SessionAgent => ({
    ...agent,
    reference: { id: `local:${sessionId}`, kind: "runtime" },
  });

  const bootEntry = async (
    entry: WorkflowEntryInput,
    continuationToken: string | undefined,
    attributes: Readonly<Record<string, string>> = {},
    usesAgentSource = false,
  ) => {
    const sessionId = `session_${createUlid()}`;
    const createdAt = new Date();
    const sessionWritable = lines.open(sessionId);
    holdStream(sessionId);
    let completed = false;
    let pinned = usesAgentSource ? options.agentSource?.() : undefined;
    let releasePinned: (() => void) | undefined;
    let effectiveEntry = entry;
    if (pinned !== undefined) {
      const scoped = scopeSessionAgent(sessionId, pinned.agent);
      releasePinned = holdSessionAgent(scoped);
      const [refKey, refValue] = writeAgentReference(scoped.reference);
      effectiveEntry = {
        ...entry,
        serializedContext: { ...entry.serializedContext, [refKey]: refValue },
      };
    }
    actor.onDispose(
      registerInProcessRun(sessionId, () => ({
        attributes,
        createdAt,
        runId: sessionId,
        status: completed ? "completed" : "running",
      })),
    );
    let boot: Awaited<ReturnType<typeof bootInitialOwner>>;
    try {
      boot = await bootInitialOwner(effectiveEntry, sessionId, {
        inboxTransport: mailbox.transportFor<SessionInboxPayload | WorkflowToolRunMessageBatch>(
          sessionId,
        ),
        sessionWritable,
        timeouts: (t) =>
          timers.timeout(t.timeoutMs, () => {
            void mailbox
              .deliver(sessionCommandHookToken(t.sessionId), {
                kind: "session-timeout",
                ownerRunId: t.sessionId,
              })
              .catch(() => {});
          }),
        async settleContinuationConflict({ command, continuationToken: token }) {
          if (mailbox.holder(token) === undefined)
            throw new Error(`No session here holds continuation "${token}".`);
          await deliverCommand(token, command);
        },
      });
    } catch (error) {
      releasePinned?.();
      throw error;
    }
    if (boot === undefined) {
      releasePinned?.();
      const holder = mailbox.holder(continuationToken ?? "");
      if (holder === undefined) throw new Error("The session's address is held elsewhere.");
      return { claimedContinuation: false, sessionId: holder };
    }
    const swapPinnedAgent = (): "retained" | "upgraded" => {
      const latest = options.agentSource!();
      if (latest.revision === pinned!.revision) return "retained";
      const previousRelease = releasePinned;
      const scoped = scopeSessionAgent(sessionId, latest.agent);
      releasePinned = holdSessionAgent(scoped);
      previousRelease?.();
      pinned = latest;
      forgetSessionLive(sessionId);
      return "upgraded";
    };
    const perSessionHost: SessionHost =
      !usesAgentSource || options.agentSource === undefined || pinned === undefined
        ? sessionHost
        : {
            ...sessionHost,
            codeUpgrade: (snapshot): CodeUpgradePort => ({
              get currentRevision() {
                return pinned!.revision;
              },
              transferCost: "zero",
              async upgrade(targetRevision) {
                const latest = options.agentSource!();
                if (latest.revision === pinned!.revision) return "retained";
                if (targetRevision === "") {
                  const live = snapshot();
                  const state = live.sessionState.snapshot.session.state;
                  const upgradeState = readCodeUpgradeState(state);
                  const stack = await pinned!.agent.harness();
                  const ctx = await deserializeContext(live.serializedContext);
                  const decision = await evaluateCodeUpgrade(stack, {
                    ...harnessObserverContext(ctx, {
                      history: live.history,
                      sessionId,
                      view: storedProjection(state).view,
                    }),
                    currentRevision: pinned!.revision,
                    ...(upgradeState?.lastUpgradedAt !== undefined && {
                      lastUpgradedAt: upgradeState.lastUpgradedAt,
                    }),
                    targetRevision: latest.revision,
                    transferCost: "zero",
                  });
                  if (decision === "skip" || decision.afterIdleMs > 0) return "retained";
                }
                return swapPinnedAgent();
              },
            }),
          };
    actor.startSession(
      sessionId,
      () =>
        withoutActiveContextScope(async () => {
          await runPreparedSession(boot.session, boot.inbox, perSessionHost);
        }),
      () => {
        completed = true;
        releasePinned?.();
        if (entry.retention === 0) expireSoon(sessionId);
      },
    );
    return { claimedContinuation: true, sessionId };
  };

  const prewarmSession = async (sessionId: string) => ({
    status: (mailbox.holder(sessionCommandHookToken(sessionId)) !== undefined
      ? "ready"
      : "no_active_session") as "ready" | "no_active_session",
  });

  const buildRuntime = (cfg: SessionRuntimeConfig): LocalRuntime => {
    const usesAgentSource = options.agentSource !== undefined && cfg === config;
    if (cfg.agent?.reference.kind === "runtime") actor.onDispose(holdSessionAgent(cfg.agent));
    const agentId = cfg.compiledArtifactsSource?.agentId;
    const baseRuntime: LocalRuntime = {
      async createSession(input: RunInput): Promise<RunHandle> {
        const entryConfig: SessionRuntimeConfig =
          usesAgentSource && cfg.agent !== undefined
            ? { ...cfg, agent: options.agentSource!().agent }
            : cfg;
        const prepared = await prepareInitialEntry(entryConfig, input);
        const rawAddress =
          agentId === undefined || input.continuationToken === undefined
            ? input.continuationToken
            : unscopeContinuationToken(input.continuationToken, agentId);
        const started = await bootEntry(
          prepared.entry,
          input.continuationToken,
          {
            [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute(input),
            ...(input.parent === undefined ? sessionAddressAttributes(rawAddress) : {}),
            ...(agentId !== undefined && { [SESSION_AGENT_ATTRIBUTE]: agentId }),
            ...(input.externalInvocation
              ? buildInvocationAttributes(input.externalInvocation)
              : {}),
          },
          usesAgentSource,
        );
        const delivery = prepared.input.delivery;
        let events: ReadableStream | undefined;
        const base = {
          sessionId: started.sessionId,
          ...(delivery && { deliveryId: delivery.deliveryId }),
        };
        return started.claimedContinuation
          ? {
              ...base,
              get events() {
                return (events ??= readSessionEventStream(started.sessionId));
              },
            }
          : {
              ...base,
              claimedContinuation: false,
              events: readSessionEventStream(started.sessionId),
            };
      },
      startEntry: (entry) => actor.working(() => bootEntry(entry, undefined, {}, usesAgentSource)),
      dispatchContinuation: async ({ command, continuationToken }) =>
        await deliverCommand(continuationToken, command),
      dispatchSession: async ({ command, sessionId }) =>
        await deliverCommand(sessionCommandHookToken(sessionId), command),
      prewarmSession,
      resolveContinuation: async (token) => {
        const sessionId = mailbox.holder(token);
        return sessionId === undefined ? undefined : { sessionId };
      },
      getEventStream: async (id, opts) => {
        await adoptStored(id);
        return opts?.follow === false
          ? readSessionEventHistory(id, opts.startIndex, opts.signal)
          : readSessionEventStream(id, opts?.startIndex, opts?.signal);
      },
      getLineStream: async (id, opts) => {
        await adoptStored(id);
        return opts?.follow === false
          ? readSessionRecordHistory(id, opts.startIndex, opts.tailIndex)
          : readSessionRecords(id, opts?.startIndex);
      },
      getStreamTailIndex: async (id) => (
        await adoptStored(id),
        await readSessionStreamTailIndex(id)
      ),
      getStreamTailInfo: async (id) => (await adoptStored(id), await readSessionStreamTailInfo(id)),
      getTurnState: async (id) => (await adoptStored(id), await readSessionActiveTurn(id)),
      readChildBinding: readRemoteChildBinding,
      settled: actor.settled,
      holds: (token) => mailbox.holder(token) !== undefined,
      stepsRunning: actor.stepsRunning,
      idle: actor.idle,
      registerWorkflow: runs.registerWorkflow,
      dispose,
    };
    if (agentId === undefined) return baseRuntime;
    return {
      ...baseRuntime,
      ...scopeRuntimeContinuations(baseRuntime, agentId),
      holds: (token) => mailbox.holder(scopeContinuationToken(token, agentId)) !== undefined,
    };
  };

  const runtimeFor = (child: SessionRuntimeConfig): LocalRuntime => {
    if (child.agent !== undefined) {
      if (child.dynamicSubagentAgentConfig || child.agentSessionRuntimeOverrides)
        return buildRuntime(child);
      let runtime = agentRuntimes.get(child.agent);
      if (runtime === undefined) agentRuntimes.set(child.agent, (runtime = buildRuntime(child)));
      return runtime;
    }
    if (child.dynamicSubagentAgentConfig || child.agentSessionRuntimeOverrides)
      return buildRuntime(child);
    const key = JSON.stringify(child);
    let runtime = runtimes.get(key);
    if (runtime === undefined) runtimes.set(key, (runtime = buildRuntime(child)));
    return runtime;
  };

  return runtimeFor(config);
}
