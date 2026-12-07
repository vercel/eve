import type {
  DispatchContinuationInput,
  DispatchSessionInput,
  RunHandle,
  RunInput,
  Runtime,
  SessionCommand,
  SessionCommandResult,
} from "#channel/types.js";
import { readRemoteChildBinding } from "#execution/child-binding.js";
import { registerInProcessRun, registerSessionLineStore } from "#execution/hosts.js";
import { prepareInitialEntry, type SessionRuntimeConfig } from "#execution/initial-entry.js";
import {
  readSessionEventHistory,
  readSessionEventStream,
  readSessionRecordHistory,
  readSessionRecords,
  readSessionStreamTailIndex,
} from "#execution/session-event-stream.js";
import { sessionCommandHookToken } from "#execution/session-inbox/address.js";
import { bootInitialOwner } from "#execution/session/owner-boot.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { runPreparedSession } from "#execution/session/program.js";
import type {
  SessionTimeoutControl,
  SessionTimeoutInput,
} from "#execution/session/timeout-control.js";
import { sessionOwnerAuth } from "#channel/conversation-context.js";
import {
  buildInvocationAttributes,
  INVOCATION_OWNER_ATTRIBUTE,
  invocationOwnerKey,
} from "#internal/invocation/metadata.js";
import { sessionOwnedBy } from "#internal/invocation/owned-run.js";
import { holdSessionAgent, type SessionAgent } from "#runtime/sessions/session-agent.js";
import { createUlid } from "#shared/ulid.js";
import { createInProcessHost, type InProcessHost, type InProcessHostOptions } from "./host.js";
import type { WorkflowFunction } from "./runs.js";

export type InProcessRuntimeOptions = InProcessHostOptions;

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

export function createInProcessRuntime(
  config: SessionRuntimeConfig,
  options: InProcessRuntimeOptions = {},
): InProcessRuntime {
  const runtimes = new Map<string, InProcessRuntime>();
  const agentRuntimes = new WeakMap<SessionAgent, InProcessRuntime>();
  const runtimeFor = (child: SessionRuntimeConfig): InProcessRuntime => {
    if (child.agent !== undefined) {
      if (
        child.dynamicSubagentAgentConfig !== undefined ||
        child.agentSessionRuntimeOverrides !== undefined
      ) {
        return runtimeOn(host, child);
      }
      let runtime = agentRuntimes.get(child.agent);
      if (runtime === undefined) agentRuntimes.set(child.agent, (runtime = runtimeOn(host, child)));
      return runtime;
    }
    const key = JSON.stringify(child);
    let runtime = runtimes.get(key);
    if (runtime === undefined) runtimes.set(key, (runtime = runtimeOn(host, child)));
    return runtime;
  };
  const host = createInProcessHost(options, runtimeFor);
  return runtimeFor(config);
}

function runtimeOn(host: InProcessHost, config: SessionRuntimeConfig): InProcessRuntime {
  const { inboxes, lines, running } = host;
  if (config.agent !== undefined && config.agent.reference.kind === "runtime") {
    host.onDispose(holdSessionAgent(config.agent));
  }

  const startEntry = (
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
    continuationToken: string | undefined,
  ): Promise<{ readonly sessionId: string; readonly claimedContinuation: boolean }> =>
    host.working(() => bootEntry(entry, continuationToken));
  const bootEntry = async (
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
    continuationToken: string | undefined,
    attributes: Readonly<Record<string, string>> = {},
  ): Promise<{ readonly sessionId: string; readonly claimedContinuation: boolean }> => {
    const sessionId = `session_${createUlid()}`;
    const createdAt = new Date();
    const sessionWritable = lines.open(sessionId);
    host.onDispose(registerSessionLineStore(sessionId, lines));
    let completed = false;
    host.onDispose(
      registerInProcessRun(sessionId, () => ({
        attributes,
        createdAt,
        runId: sessionId,
        status: completed ? "completed" : "running",
      })),
    );
    const boot = await bootInitialOwner(
      { ...entry, ownerDeploymentId: host.deploymentId },
      sessionId,
      {
        inboxTransport: inboxes.transportFor(sessionId),
        sessionWritable,
        timeouts: (timeoutInput) =>
          createInProcessTimeoutControl(timeoutInput, async (token, command) => {
            await inboxes.deliver(token, command);
          }),
        async settleContinuationConflict({ command, continuationToken: token }) {
          if (inboxes.holder(token) === undefined)
            throw new Error(`No session here holds continuation "${token}".`);
          await host.deliverCommand(token, command);
        },
      },
    );
    if (boot === undefined) {
      const holder = inboxes.holder(continuationToken ?? "");
      if (holder === undefined) throw new Error("The session's address is held elsewhere.");
      return { claimedContinuation: false, sessionId: holder };
    }
    const session = runPreparedSession(boot.session, boot.inbox, host.sessionHost).then(
      () => undefined,
      () => undefined,
    );
    running.set(sessionId, session);
    void session.finally(() => {
      completed = true;
      running.delete(sessionId);
      if (entry.retention === 0) {
        const timer = setTimeout(() => lines.expire(sessionId), 50);
        timer.unref?.();
      }
    });
    return { claimedContinuation: true, sessionId };
  };

  return {
    async createSession(input: RunInput): Promise<RunHandle> {
      const prepared = await prepareInitialEntry(config, input);
      const attributes = {
        [INVOCATION_OWNER_ATTRIBUTE]: invocationOwnerKey(sessionOwnerAuth(input)),
        ...(input.externalInvocation === undefined
          ? {}
          : buildInvocationAttributes(input.externalInvocation)),
      };
      const started = await bootEntry(prepared.entry, input.continuationToken, attributes);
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

    ownsSession: sessionOwnedBy,

    startEntry: (entry) => startEntry(entry, undefined),

    async dispatchContinuation<TCommand extends SessionCommand>(
      input: DispatchContinuationInput<TCommand>,
    ): Promise<SessionCommandResult<TCommand>> {
      if (input.command.kind === "prewarm") {
        return { status: "unsupported" } as SessionCommandResult<TCommand>;
      }
      return await host.deliverCommand(input.continuationToken, input.command);
    },

    async dispatchSession<TCommand extends SessionCommand>(
      input: DispatchSessionInput<TCommand>,
    ): Promise<SessionCommandResult<TCommand>> {
      if (input.command.kind === "prewarm") {
        const status =
          inboxes.holder(sessionCommandHookToken(input.sessionId)) !== undefined
            ? "ready"
            : "no_active_session";
        return { status } as SessionCommandResult<TCommand>;
      }
      return await host.deliverCommand(sessionCommandHookToken(input.sessionId), input.command);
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

    async readChildBinding(parentSessionId, childSessionId) {
      return await readRemoteChildBinding(parentSessionId, childSessionId);
    },

    async settled(sessionId) {
      await running.get(sessionId);
    },

    holds: (token) => inboxes.holder(token) !== undefined,

    stepsRunning: (sessionId) => host.stepsRunning(sessionId),

    idle: () => host.idle(),

    registerWorkflow: (workflowId, workflowBody) =>
      host.runs.registerWorkflow(workflowId, workflowBody),

    dispose: () => host.dispose(),
  };
}

function createInProcessTimeoutControl(
  input: SessionTimeoutInput,
  deliverTimeout: (
    token: string,
    command: { readonly kind: "session-timeout"; readonly ownerRunId: string },
  ) => Promise<void>,
): SessionTimeoutControl | undefined {
  const { sessionId, timeoutMs } = input;
  if (timeoutMs === false) return undefined;
  let lastActivityAt =
    input.deadline === undefined ? Date.now() : input.deadline.getTime() - timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const arm = (deadlineMs: number): void => {
    if (timer !== undefined) clearTimeout(timer);
    if (disposed) return;
    const delay = Math.min(2_147_483_647, Math.max(0, deadlineMs - Date.now()));
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed) return;
      void deliverTimeout(sessionCommandHookToken(sessionId), {
        kind: "session-timeout",
        ownerRunId: sessionId,
      }).catch(() => undefined);
    }, delay);
    timer.unref?.();
  };

  return {
    getDeadline: () => new Date(lastActivityAt + timeoutMs),
    recordActivity() {
      lastActivityAt = Date.now();
    },
    async start() {
      arm(lastActivityAt + timeoutMs);
    },
    async handleTimerElapsed() {
      const deadlineMs = lastActivityAt + timeoutMs;
      if (Date.now() < deadlineMs) {
        arm(deadlineMs);
        return "extended";
      }
      return "expired";
    },
    async dispose() {
      disposed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
