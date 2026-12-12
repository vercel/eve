import type {
  RunHandle,
  RunInput,
  Runtime,
  SessionCommand,
  SessionCommandResult,
} from "#channel/types.js";
import {
  hasSessionLineStore,
  registerHost,
  registerInProcessRemoteBinding,
  registerInProcessRun,
  registerSessionLineStore,
  type SignInCallbacks,
} from "#execution/hosts.js";
import { prepareInitialEntry, type SessionRuntimeConfig } from "#execution/initial-entry.js";
import { buildInvocationAttributes } from "#execution/invocation/metadata.js";
import {
  activeCommandResult,
  identifyCommand,
  inactiveCommandResult,
} from "#execution/session-commands.js";
import { readSessionEventStream } from "#execution/session-event-stream.js";
import type { SessionInboxPayload } from "#execution/session-inbox/inbox.js";
import { SESSION_MEMBERS_ATTRIBUTE, sessionMembersAttribute } from "#execution/session-members.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { bootInitialOwner } from "#execution/session/owner-boot.js";
import { runPreparedSession, type SessionHost } from "#execution/session/program.js";
import { turnStepOn } from "#execution/session/turn-step.js";
import type { WorkflowToolRunMessageBatch } from "#execution/tools/workflow/messages.js";
import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { createHookMailbox } from "#hosts/local/hook-mailbox.js";
import { createInProcessRuns } from "#hosts/local/runs.js";
import {
  closeSharedPools,
  createCachedRuntimeFactory,
  createIdleTracker,
  createSessionStreamReaders,
  deliverRouted,
  emitOutOfBandData,
  NO_STEP_RUNTIME,
  unavailable,
  type LocalRuntime,
  type LocalRuntimeOptions,
} from "#hosts/local/runtime.js";
import { createLocalTimers } from "#hosts/local/timers.js";
import { createInProcessToolStubs } from "#hosts/local/tool-stubs.js";
import { dispatchCoordinationOn } from "#hosts/workflow/runtime/coordination-dispatch-step.js";
import { applyRunMessagesOn } from "#hosts/workflow/tools/apply-run-messages.js";
import { holdSessionAgent } from "#runtime/sessions/session-agent.js";
import {
  logicalSessionInboxToken,
  sessionCommandHookToken,
} from "#shared/session-inbox-address.js";
import { createUlid } from "#shared/ulid.js";
import type { DeliveryScheduler } from "./deliveries.js";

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

export interface EmulatorRuntimeOptions extends LocalRuntimeOptions {
  readonly stepHost?: StepHost;
}

export interface EmulatorRuntime extends LocalRuntime {
  holds(token: string): boolean;
  stepsRunning(sessionId: string): number;
  startEntry(
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
  ): Promise<{ readonly sessionId: string }>;
}

export function createWorkflowEmulatorRuntime(
  config: SessionRuntimeConfig,
  options: EmulatorRuntimeOptions = {},
): EmulatorRuntime {
  const { stepHost } = options;
  const now = options.now ?? Date.now;
  const cross = stepHost?.cross ?? (async <T>(value: T) => value);
  const timers = createLocalTimers(now);
  const rawMailbox = createHookMailbox({ cross, deliveries: stepHost?.deliveries });
  const { idle, waitGrace, working } = createIdleTracker();
  const running = new Map<string, Promise<void>>();
  const steps = new Map<string, number>();
  const releases: (() => void)[] = [];
  const mailbox = {
    ...rawMailbox,
    deliver: (t: string, p: unknown) => working(() => rawMailbox.deliver(t, p)),
  };
  const storage: SessionStorage = options.storage ?? createMemoryStorage();
  const lines = createStoredLineStore(storage);
  const expirations = new Map<string, () => Promise<void>>();
  const expireSoon = (sessionId: string) => {
    let inFlightExpire: Promise<void> | undefined;
    const expire = () =>
      (inFlightExpire ??= lines.expire(sessionId).then(
        () => void expirations.delete(sessionId),
        (error: unknown) => {
          inFlightExpire = undefined;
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
    releases.push(registerSessionLineStore(sessionId, lines));
  };
  const adoptStored = async (sessionId: string) => {
    if (options.storage === undefined || disposed || streams.has(sessionId)) return;
    if ((await lines.has(sessionId)) && !hasSessionLineStore(sessionId)) holdStream(sessionId);
  };

  const settled = async (id: string) => void (await running.get(id));
  const trackStep = async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    steps.set(id, (steps.get(id) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const left = (steps.get(id) ?? 1) - 1;
      if (left === 0) steps.delete(id);
      else steps.set(id, left);
    }
  };

  const deliverCommand = async <TCommand extends SessionCommand>(
    token: string,
    command: TCommand,
  ): Promise<SessionCommandResult<TCommand>> => {
    const identified = identifyCommand(command);
    if (identified.kind === "emit-data") {
      const owner = mailbox.holder(token);
      if (owner === undefined) return inactiveCommandResult(identified);
      const outcome = await emitOutOfBandData(lines, owner, identified.data);
      if (outcome === "appended") return activeCommandResult(identified, owner);
      if (outcome === "expired") return inactiveCommandResult(identified);
    }
    const delivery = await mailbox.deliver(token, identified);
    if (delivery?.kind !== "delivered") return inactiveCommandResult(identified);
    if (identified.kind === "reset") await settled(delivery.owner);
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
    setAttributes: async () => {},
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
  const dispatchRuns = dispatchCoordinationOn(runs.startRun);
  const sessionHost: SessionHost = {
    toolStubs,
    applyRunMessages: (i) => working(() => applyMessages(i)),
    dispatchRuns: (i) => working(() => dispatchRuns(i)),
    runTurnStep: ({ abortSignal, sessionWritable, steeringSignal, ...data }) =>
      working(async () => {
        const { sessionId } = data.sessionState;
        const step = (input: typeof data, writable: WritableStream<Uint8Array>) =>
          runTurnStep({ ...input, abortSignal, sessionWritable: writable, steeringSignal });
        try {
          return await trackStep(sessionId, () =>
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

  releases.push(
    registerHost({
      deliver: async (token, payload) =>
        (await mailbox.deliver(logicalSessionInboxToken(token) ?? token, payload))?.kind,
      runEnded: runs.runEnded,
      cancelRun: runs.cancelRun,
      ...(stepHost && { stepAttempt: () => stepHost.attempt() }),
      signInCallbacks: (sessionId) => (running.has(sessionId) ? signInCallbacks : undefined),
    }),
  );

  const dispose = async () => {
    disposed = true;
    await runs.stopAll("The in-process host is stopping.");
    if (!(await waitGrace(options.disposeGraceMs ?? 5_000))) {
      await Promise.all(
        [...running.keys()].map((id) =>
          rawMailbox
            .deliver(
              sessionCommandHookToken(id),
              identifyCommand({ deliveryId: `in-process-dispose:${id}`, kind: "reset" }),
            )
            .catch(() => {}),
        ),
      );
    }
    rawMailbox.closeAll();
    await Promise.all(running.values());
    try {
      await Promise.all([...expirations.values()].map((expire) => expire()));
    } finally {
      await closeSharedPools();
      timers.dispose();
      for (const release of releases.splice(0)) release();
    }
  };

  const bootEntry = async (
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
    continuationToken: string | undefined,
    attributes: Readonly<Record<string, string>> = {},
  ) => {
    const sessionId = `session_${createUlid()}`;
    const createdAt = new Date();
    const sessionWritable = lines.open(sessionId);
    holdStream(sessionId);
    let completed = false;
    releases.push(
      registerInProcessRun(sessionId, () => ({
        attributes,
        createdAt,
        runId: sessionId,
        status: completed ? "completed" : "running",
      })),
    );
    const boot = await bootInitialOwner({ ...entry, ownerDeploymentId: "in-process" }, sessionId, {
      inboxTransport: mailbox.transportFor<SessionInboxPayload | WorkflowToolRunMessageBatch>(
        sessionId,
      ),
      sessionWritable,
      timeouts: (t) =>
        timers.timeout(t.timeoutMs, t.deadline, () => {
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
    if (boot === undefined) {
      const holder = mailbox.holder(continuationToken ?? "");
      if (holder === undefined) throw new Error("The session's address is held elsewhere.");
      return { claimedContinuation: false, sessionId: holder };
    }
    const done = (async () =>
      void (await runPreparedSession(boot.session, boot.inbox, sessionHost)))()
      .catch(() => {})
      .finally(() => {
        completed = true;
        if (entry.retention === 0) expireSoon(sessionId);
        if (running.get(sessionId) === done) running.delete(sessionId);
      });
    running.set(sessionId, done);
    return { claimedContinuation: true, sessionId };
  };

  const prewarmSession = async (sessionId: string) => ({
    status: (mailbox.holder(sessionCommandHookToken(sessionId)) !== undefined
      ? "ready"
      : "no_active_session") as "ready" | "no_active_session",
  });

  const streamReaders = createSessionStreamReaders(adoptStored);

  const runtimeFor = createCachedRuntimeFactory<EmulatorRuntime>((cfg) => {
    if (cfg.agent?.reference.kind === "runtime") releases.push(holdSessionAgent(cfg.agent));
    return {
      async createSession(input: RunInput): Promise<RunHandle> {
        const prepared = await prepareInitialEntry(cfg, input);
        const started = await bootEntry(prepared.entry, input.continuationToken, {
          [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute(input),
          ...(input.externalInvocation ? buildInvocationAttributes(input.externalInvocation) : {}),
        });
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
      startEntry: (entry) => working(() => bootEntry(entry, undefined)),
      dispatchContinuation: async ({ command, continuationToken }) =>
        command.kind === "prewarm"
          ? ({ status: "unsupported" } as SessionCommandResult<typeof command>)
          : await deliverCommand(continuationToken, command),
      dispatchSession: async ({ command, sessionId }) =>
        command.kind === "prewarm"
          ? ((await prewarmSession(sessionId)) as SessionCommandResult<typeof command>)
          : await deliverCommand(sessionCommandHookToken(sessionId), command),
      prewarmSession,
      resolveContinuation: async (token) => {
        const sessionId = mailbox.holder(token);
        return sessionId === undefined ? undefined : { sessionId };
      },
      ...streamReaders,
      settled,
      holds: (token) => mailbox.holder(token) !== undefined,
      stepsRunning: (id) => steps.get(id) ?? 0,
      idle,
      registerWorkflow: runs.registerWorkflow,
      dispose,
    };
  });

  return runtimeFor(config);
}
