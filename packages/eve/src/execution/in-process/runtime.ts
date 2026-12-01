import type {
  DeliverHookPayload,
  DispatchContinuationInput,
  DispatchSessionInput,
  RunHandle,
  RunInput,
  Runtime,
  SessionCommand,
  SessionCommandResult,
} from "#channel/types.js";
import { dispatchCoordinationOn } from "#execution/coordination-dispatch-step.js";
import { createInProcessToolStubs } from "#execution/in-process/tool-stubs.js";
import { agentSessionsOver } from "#execution/agent-sessions/sessions-over.js";
import {
  registerHost,
  registerSessionLineStore,
  resumeRoutedHook,
  resumeRoutedSessionInbox,
  type DurableHost,
  type SignInCallbacks,
} from "#execution/hosts.js";
import { prepareInitialEntry, type SessionRuntimeConfig } from "#execution/initial-entry.js";
import {
  activeCommandResult,
  identifyCommand,
  inactiveCommandResult,
} from "#execution/session-commands.js";
import {
  readSessionEventHistory,
  readSessionEventStream,
  readSessionRecordHistory,
  readSessionRecords,
  readSessionStreamTailIndex,
} from "#execution/session-event-stream.js";
import {
  sessionCommandHookToken,
  logicalSessionInboxToken,
} from "#execution/session-inbox/address.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { bootInitialOwner } from "#execution/session/owner-boot.js";
import { runPreparedSession, type SessionHost } from "#execution/session/program.js";
import { turnStepOn, type SessionStepHost } from "#execution/session/turn-step.js";
import { applyRunMessagesOn } from "#execution/tools/workflow/apply-run-messages.js";
import { mcpClientPool } from "#runtime/connections/mcp-client-pool.js";
import { isHookNotFound } from "#shared/run-errors.js";
import { createUlid } from "#shared/ulid.js";
import {
  createMemoryInboxRegistry,
  type DeliveryTiming,
  type MemoryInboxRegistry,
} from "./inbox-transport.js";
import { createMemoryLineStore } from "./line-store.js";
import { createInProcessRuns, type WorkflowFunction } from "./runs.js";
import { createStepAttempts, type StepFaults } from "./step-attempts.js";
import { acrossStepBoundary, structuredCloneBoundary, type StepBoundary } from "./step-boundary.js";

export const IN_PROCESS_DEPLOYMENT_ID = "in-process";

export interface InProcessRuntimeOptions {
  readonly stepBoundary?: StepBoundary;
  readonly callbackBaseUrl?: string;
  /** @internal */
  readonly stepFaults?: StepFaults;
  readonly disposeGraceMs?: number;
  readonly deliveries?: DeliveryTiming;
}

export interface InProcessRuntime extends Runtime {
  settled(sessionId: string): Promise<void>;
  holds(token: string): boolean;
  stepsRunning(sessionId: string): number;
  idle(): Promise<void>;
  startEntry(
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
  ): Promise<{ readonly sessionId: string }>;
  registerWorkflow(workflowId: string, body: WorkflowFunction): void;
  dispose(): Promise<void>;
}

function unavailable(what: string): never {
  throw new Error(
    `${what} needs a deployment, which an in-process session doesn't have. Run the agent with \`eve dev\` or deploy it.`,
  );
}

const NO_STEP_RUNTIME: Runtime = {
  createSession: async () => unavailable("Starting a session from a tool"),
  dispatchContinuation: async () => unavailable("Sending to another session"),
  dispatchSession: async () => unavailable("Sending to another session"),
  getEventStream: async () => unavailable("Reading another session"),
  getLineStream: async () => unavailable("Reading another session"),
  getStreamTailIndex: async () => unavailable("Reading another session"),
  resolveContinuation: async () => unavailable("Resolving another session"),
};

const deliverRouted: DurableHost["deliver"] = async (to, payload) => {
  if ("hook" in to) return await resumeRoutedHook(to.hook, payload);
  if ("session" in to)
    return await resumeRoutedSessionInbox(to.session, payload as DeliverHookPayload);
  try {
    await resumeRoutedHook(to.signIn, payload);
  } catch (error) {
    if (!isHookNotFound(error)) throw error;
  }
};

const DISPOSE_GRACE_MS = 5_000;
const RESET_RELEASE_TIMEOUT_MS = 30_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

export function createInProcessRuntime(
  config: SessionRuntimeConfig,
  options: InProcessRuntimeOptions = {},
): InProcessRuntime {
  const lines = createMemoryLineStore();
  const stepBoundary = options.stepBoundary ?? structuredCloneBoundary;
  const work = createWorkCounter();
  const registry = createMemoryInboxRegistry(stepBoundary, {
    ...(options.deliveries !== undefined && { deliveries: options.deliveries }),
  });
  const inboxes: MemoryInboxRegistry = {
    ...registry,
    deliver: (token, payload) => work.count(() => registry.deliver(token, payload)),
  };
  const timers = createTimers();
  const running = new Map<string, Promise<void>>();
  const steps = new Map<string, number>();
  const releases: (() => void)[] = [];
  const toolStubs = createInProcessToolStubs();
  const attempts = createStepAttempts(options.stepFaults);
  const runtimes = new Map<string, InProcessRuntime>();

  const deliverCommand = async <TCommand extends SessionCommand>(
    token: string,
    command: TCommand,
  ): Promise<SessionCommandResult<TCommand>> => {
    const identified = identifyCommand(command);
    const delivery = await inboxes.deliver(token, identified);
    if (delivery?.kind !== "delivered") return inactiveCommandResult(identified);
    if (identified.kind === "reset") await addressesReleased(inboxes, delivery.owner);
    return activeCommandResult(identified, delivery.owner);
  };

  const dispatchSession: Runtime["dispatchSession"] = async ({ command, sessionId }) =>
    await deliverCommand(sessionCommandHookToken(sessionId), command);

  const runtimeFor = (child: SessionRuntimeConfig): InProcessRuntime => {
    const key = JSON.stringify(child);
    let runtime = runtimes.get(key);
    if (runtime === undefined) runtimes.set(key, (runtime = runtimeOn(child)));
    return runtime;
  };

  const runs = createInProcessRuns({
    dispatchSession,
    inboxes,
    runtimeFor,
    stepBoundary,
    timers: { until: timers.until },
    toolStubs,
  });

  const { stopLate } = agentSessionsOver({
    deliveryId: (kind, sessionId) => `agent-session:late:${createUlid()}:${sessionId}:${kind}`,
    local: {
      start: async () => {
        throw new Error("A session's children are opened by its runs.");
      },
      command: async (session, command) =>
        await dispatchSession({ command, sessionId: session.address.sessionId }),
      async commandLate(sessionId, command) {
        await dispatchSession({ command, sessionId });
      },
    },
    remote: undefined,
  });

  const signInCallbacks: SignInCallbacks | undefined =
    options.callbackBaseUrl === undefined
      ? undefined
      : { callbackBaseUrl: options.callbackBaseUrl.replace(/\/$/, ""), deliver: deliverRouted };
  const stepHost: SessionStepHost = {
    createRuntime: () => NO_STEP_RUNTIME,
    setAttributes: async () => {},
    toolStubs,
    ...signInCallbacks,
  };
  const runTurnStep = turnStepOn(stepHost);

  const applyRunMessages = applyRunMessagesOn({
    recordRemoteBinding: async () => unavailable("A remote agent"),
    stopLate,
  });
  const dispatchRuns = dispatchCoordinationOn(runs.startRun);
  const sessionHost: SessionHost = {
    toolStubs,
    applyRunMessages: (input) => work.count(() => applyRunMessages(input)),
    dispatchRuns: (input) => work.count(() => dispatchRuns(input)),
    runTurnStep: (input) =>
      work.count(async () => {
        const { abortSignal, sessionWritable, steeringSignal, ...data } = input;
        const { sessionId } = input.sessionState;
        steps.set(sessionId, (steps.get(sessionId) ?? 0) + 1);
        try {
          const result = await attempts.run(
            {
              name: "turnStep",
              sessionId,
              ...(abortSignal !== undefined && { signal: abortSignal }),
            },
            async (attempt) => ({
              ...(await acrossStepBoundary(stepBoundary, data)),
              abortSignal,
              sessionWritable: attempts.writable(attempt, sessionWritable),
              steeringSignal,
            }),
            runTurnStep,
          );
          return await acrossStepBoundary(stepBoundary, result);
        } finally {
          const left = (steps.get(sessionId) ?? 1) - 1;
          if (left === 0) steps.delete(sessionId);
          else steps.set(sessionId, left);
          await inboxes.heard();
        }
      }),
    until: (at) => timers.until(at),
  };

  const onDispose = (release: () => void): void => {
    releases.push(release);
  };

  releases.push(
    registerHost({
      async deliver(token, payload) {
        const delivery = await inboxes.deliver(logicalSessionInboxToken(token) ?? token, payload);
        return delivery?.kind;
      },
      runEnded: (runId) => runs.runEnded(runId),
      cancelRun: (runId, reason) => runs.cancelRun(runId, reason),
      stepAttempt: () => attempts.current(),
      signInCallbacks: (sessionId) => (running.has(sessionId) ? signInCallbacks : undefined),
    }),
  );

  function runtimeOn(child: SessionRuntimeConfig): InProcessRuntime {
    const bootEntry = async (
      entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
      continuationToken: string | undefined,
    ): Promise<{ readonly sessionId: string; readonly claimedContinuation: boolean }> => {
      const sessionId = `session_${createUlid()}`;
      const sessionWritable = lines.open(sessionId);
      onDispose(registerSessionLineStore(sessionId, lines));
      const boot = await bootInitialOwner(
        { ...entry, ownerDeploymentId: IN_PROCESS_DEPLOYMENT_ID },
        sessionId,
        {
          inboxTransport: inboxes.transportFor(sessionId),
          sessionWritable,
          timeouts: () => undefined,
          async settleContinuationConflict({ command, continuationToken: token }) {
            if (inboxes.holder(token) === undefined)
              throw new Error(`No session here holds continuation "${token}".`);
            await deliverCommand(token, command);
          },
        },
      );
      if (boot === undefined) {
        const holder = inboxes.holder(continuationToken ?? "");
        if (holder === undefined) throw new Error("The session's address is held elsewhere.");
        return { claimedContinuation: false, sessionId: holder };
      }
      const session = runPreparedSession(boot.session, boot.inbox, sessionHost).then(
        () => undefined,
        () => undefined,
      );
      running.set(sessionId, session);
      void session.finally(() => running.delete(sessionId));
      return { claimedContinuation: true, sessionId };
    };

    const startEntry = (
      entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
      continuationToken: string | undefined,
    ): Promise<{ readonly sessionId: string; readonly claimedContinuation: boolean }> =>
      work.count(() => bootEntry(entry, continuationToken));

    return {
      async createSession(input: RunInput): Promise<RunHandle> {
        const prepared = await prepareInitialEntry(child, input);
        const started = await startEntry(prepared.entry, input.continuationToken);
        const delivery = prepared.input.delivery;
        if (!started.claimedContinuation) {
          return {
            claimedContinuation: false,
            events: readSessionEventStream(started.sessionId),
            sessionId: started.sessionId,
            ...(delivery !== undefined && { deliveryId: delivery.deliveryId }),
          };
        }
        let events: ReadableStream | undefined;
        return {
          get events() {
            return (events ??= readSessionEventStream(started.sessionId));
          },
          sessionId: started.sessionId,
          ...(delivery !== undefined && { deliveryId: delivery.deliveryId }),
        };
      },

      startEntry: (entry) => startEntry(entry, undefined),

      async dispatchContinuation<TCommand extends SessionCommand>(
        input: DispatchContinuationInput<TCommand>,
      ): Promise<SessionCommandResult<TCommand>> {
        return await deliverCommand(input.continuationToken, input.command);
      },

      async dispatchSession<TCommand extends SessionCommand>(
        input: DispatchSessionInput<TCommand>,
      ): Promise<SessionCommandResult<TCommand>> {
        return await deliverCommand(sessionCommandHookToken(input.sessionId), input.command);
      },

      async resolveContinuation(continuationToken) {
        const sessionId = inboxes.holder(continuationToken);
        return sessionId === undefined ? undefined : { sessionId };
      },

      async getEventStream(sessionId, options) {
        return options?.follow === false
          ? readSessionEventHistory(sessionId, options.startIndex, options.signal)
          : readSessionEventStream(sessionId, options?.startIndex, options?.signal);
      },

      async getLineStream(sessionId, options) {
        return options?.follow === false
          ? readSessionRecordHistory(sessionId, options.startIndex, options.tailIndex)
          : readSessionRecords(sessionId, options?.startIndex);
      },

      async getStreamTailIndex(sessionId) {
        return await readSessionStreamTailIndex(sessionId);
      },

      async settled(sessionId) {
        await running.get(sessionId);
      },

      holds: (token) => inboxes.holder(token) !== undefined,

      stepsRunning: (sessionId) => steps.get(sessionId) ?? 0,

      idle: () => work.idle(),

      registerWorkflow: (workflowId, workflowBody) =>
        runs.registerWorkflow(workflowId, workflowBody),

      async dispose() {
        await runs.stopAll("The in-process host is stopping.");
        if (!(await restsWithin(work, options.disposeGraceMs ?? DISPOSE_GRACE_MS))) {
          await Promise.all(
            [...running.keys()].map((sessionId) =>
              registry
                .deliver(
                  sessionCommandHookToken(sessionId),
                  identifyCommand({ deliveryId: `in-process-dispose:${sessionId}`, kind: "reset" }),
                )
                .catch(() => {}),
            ),
          );
        }
        inboxes.closeAll();
        await Promise.all(running.values());
        await mcpClientPool.closeIdle();
        timers.dispose();
        for (const release of releases.splice(0)) release();
      },
    };
  }

  return runtimeFor(config);
}

function createTimers(): { until(deadline: number): Promise<void>; dispose(): void } {
  const pending = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;
  return {
    until(deadline) {
      return new Promise<void>((resolve) => {
        const arm = (): void => {
          if (disposed) return;
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            resolve();
            return;
          }
          const timer = setTimeout(
            () => {
              pending.delete(timer);
              arm();
            },
            Math.min(remaining, MAX_TIMER_MS),
          );
          timer.unref?.();
          pending.add(timer);
        };
        arm();
      });
    },
    dispose() {
      disposed = true;
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    },
  };
}

function createWorkCounter() {
  let inFlight = 0;
  const waiters = new Set<() => void>();
  return {
    async count<T>(work: () => Promise<T>): Promise<T> {
      inFlight += 1;
      try {
        return await work();
      } finally {
        inFlight -= 1;
        if (inFlight === 0) {
          for (const resolve of waiters) resolve();
          waiters.clear();
        }
      }
    },
    async idle(): Promise<void> {
      for (let quiet = 0; quiet < 3;) {
        if (inFlight > 0) {
          quiet = 0;
          await new Promise<void>((resolve) => waiters.add(resolve));
        }
        await new Promise((resolve) => setImmediate(resolve));
        quiet = inFlight === 0 ? quiet + 1 : 0;
      }
    },
  };
}

async function restsWithin(
  work: ReturnType<typeof createWorkCounter>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.idle().then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function addressesReleased(inboxes: MemoryInboxRegistry, owner: string): Promise<void> {
  const deadline = Date.now() + RESET_RELEASE_TIMEOUT_MS;
  while (inboxes.holdsAny(owner)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for session "${owner}" to release its addresses.`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}
