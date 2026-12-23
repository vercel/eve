import type { RuntimeActionResultHookPayload } from "#channel/types.js";
import { withoutActiveContextScope } from "#context/container.js";
import type { WorkflowRunAddress, WorkflowRunsPort } from "#context/core-host.js";
import { createLogger, logError } from "#context/logging.js";
import type { RunHost, RunHook } from "#execution/run-host.js";
import { lookupCodeWorkflow } from "#execution/tools/workflow/code-workflows.js";
import { toContinuationWake } from "#execution/tools/workflow/continuation-state.js";
import type { WorkflowToolRunMessage } from "#execution/tools/workflow/messages.js";
import type { WorkflowToolRunInput } from "#execution/tools/workflow/types.js";
import { FRAMEWORK_WORKFLOW_BODIES } from "#hosts/workflow/runtime/framework-workflow-bodies.js";
import { runWithInProcessWorkflowHost } from "#hosts/workflow/tools/in-process-shim.js";
import { runWorkflowToolRun } from "#hosts/workflow/tools/run.js";
import type { ContinuationWakePayload } from "#kernel/continuation.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { createUlid } from "#shared/ulid.js";

const ZERO_USAGE: TokenUsage = {
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
};

export interface InProcessWorkflowAgentRuntime {
  readonly agents?: Readonly<Record<string, { readonly description: string }>>;
  send(
    sessionId: string,
    message: MessageContent,
    options?: {
      readonly auth?: SessionAuthContext | null;
      readonly outputSchema?: JsonObject;
    },
  ): Promise<{
    readonly data?: unknown;
    readonly error?: unknown;
    readonly reply?: string;
    readonly status: string;
  }>;
  cancel(sessionId: string): Promise<void>;
  end(sessionId: string): Promise<void>;
}

const log = createLogger("hosts.workflow.in-process-runs");
const OWNER_INBOX_PREFIX = "eve:fenced-workflow:";
const FRAMEWORK_BODIES = new Map(
  FRAMEWORK_WORKFLOW_BODIES.map(({ body, workflowId }) => [workflowId, body]),
);

interface HookChannel<T> {
  readonly queue: T[];
  readonly waiters: Array<(result: IteratorResult<T, undefined>) => void>;
  closed: boolean;
}

function createHookBroker() {
  const channels = new Map<string, HookChannel<unknown>>();

  const ensure = (token: string): HookChannel<unknown> => {
    let channel = channels.get(token);
    if (channel === undefined) {
      channel = { closed: false, queue: [], waiters: [] };
      channels.set(token, channel);
    }
    return channel;
  };

  return {
    open<T>(token: string): RunHook<T> {
      const channel = ensure(token) as HookChannel<T>;
      const close = () => {
        channel.closed = true;
        for (const resolve of channel.waiters.splice(0)) {
          resolve({ done: true, value: undefined });
        }
        channels.delete(token);
      };
      const iterator: AsyncIterator<T> = {
        next() {
          if (channel.queue.length > 0) {
            return Promise.resolve({ done: false, value: channel.queue.shift()! });
          }
          if (channel.closed) {
            return Promise.resolve({ done: true, value: undefined });
          }
          return new Promise((resolve) => {
            channel.waiters.push(resolve);
          });
        },
        return() {
          close();
          return Promise.resolve({ done: true, value: undefined });
        },
      };
      return {
        token,
        claim: async () => !channel.closed,
        dispose: async () => close(),
        [Symbol.asyncIterator]: () => iterator,
      };
    },
    deliver(token: string, payload: unknown): boolean {
      const channel = channels.get(token);
      if (channel === undefined || channel.closed) return false;
      const waiter = channel.waiters.shift();
      if (waiter !== undefined) waiter({ done: false, value: payload });
      else channel.queue.push(payload);
      return true;
    },
    closeAll() {
      for (const channel of channels.values()) {
        channel.closed = true;
        for (const resolve of channel.waiters.splice(0)) {
          resolve({ done: true, value: undefined });
        }
      }
      channels.clear();
    },
  };
}

export function createInProcessWorkflowRunsPort(options: {
  readonly agentRuntime?: InProcessWorkflowAgentRuntime;
  readonly onWake: (sessionId: string, wake: ContinuationWakePayload) => Promise<void> | void;
}): { readonly port: WorkflowRunsPort; close(): Promise<void> } {
  const hooks = createHookBroker();
  const runs = new Map<
    string,
    { readonly hookToken: string; ended: boolean; finished?: Promise<void> }
  >();

  const runHostFor = (runId: string): RunHost => {
    let seq = 0;
    const agentRt = options.agentRuntime;
    const dispatchChild = (
      childSessionId: string,
      input: {
        readonly auth: { readonly current: SessionAuthContext | null };
        readonly callId?: string;
        readonly key: string;
        readonly message: MessageContent<string | URL>;
        readonly name: string;
        readonly outputSchema?: JsonObject;
        readonly replyId?: string;
        readonly replyTo: string;
      },
    ): string => {
      const deliveryId = `wf_del_${createUlid()}`;
      if (agentRt === undefined) return deliveryId;
      void withoutActiveContextScope(() =>
        agentRt.send(childSessionId, input.message as MessageContent, {
          auth: input.auth.current,
          ...(input.outputSchema !== undefined && { outputSchema: input.outputSchema }),
        }),
      )
        .then((turn) => {
          const succeededOutput = (
            input.outputSchema !== undefined ? (turn.data ?? null) : (turn.reply ?? null)
          ) as JsonValue;
          const payload: RuntimeActionResultHookPayload = {
            kind: "runtime-action-result",
            results: [
              {
                callId: input.callId ?? input.key,
                kind: "subagent-result",
                origin: "child",
                outcome: {
                  kind: "parked",
                  result:
                    turn.status === "completed"
                      ? { kind: "succeeded", output: succeededOutput }
                      : turn.status === "cancelled"
                        ? { kind: "cancelled" }
                        : {
                            error:
                              turn.error instanceof Error
                                ? turn.error.message
                                : typeof turn.error === "object" &&
                                    turn.error !== null &&
                                    "message" in turn.error
                                  ? String((turn.error as { readonly message: unknown }).message)
                                  : "Agent turn failed.",
                            kind: "failed",
                          },
                  usageDelta: ZERO_USAGE,
                },
                output:
                  turn.status === "completed"
                    ? { type: "json", value: succeededOutput }
                    : { type: "error-text", value: "Agent turn failed." },
                ...(input.replyId !== undefined && { replyId: input.replyId }),
                subagentName: input.name,
              },
            ],
          };
          hooks.deliver(input.replyTo, payload);
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          const payload: RuntimeActionResultHookPayload = {
            kind: "runtime-action-result",
            results: [
              {
                callId: input.callId ?? input.key,
                kind: "subagent-result",
                origin: "child",
                outcome: {
                  kind: "parked",
                  result: { error: message, kind: "failed" },
                  usageDelta: ZERO_USAGE,
                },
                output: { type: "error-text", value: message },
                ...(input.replyId !== undefined && { replyId: input.replyId }),
                subagentName: input.name,
              },
            ],
          };
          hooks.deliver(input.replyTo, payload);
        });
      return deliveryId;
    };
    const agentSessions: RunHost["agentSessions"] =
      agentRt === undefined
        ? {
            async open() {
              throw new Error("ctx.agent inside defineWorkflowTool requires the Workflow host.");
            },
            async send() {
              throw new Error("ctx.agent inside defineWorkflowTool requires the Workflow host.");
            },
            async cancelTurn() {},
            async end() {},
            async stopLate() {},
          }
        : {
            async open(input) {
              const childSessionId = `wf_agent_${createUlid()}`;
              const deliveryId = dispatchChild(childSessionId, input);
              return {
                address: {
                  continuationToken: `subagent:${childSessionId}`,
                  kind: "local",
                  name: input.name,
                  nodeId: input.name,
                  sessionId: childSessionId,
                },
                deliveryId,
              };
            },
            async send(input) {
              const childSessionId = input.address.sessionId;
              const deliveryId = dispatchChild(childSessionId, {
                ...input,
                key: input.key,
                name: input.address.name,
              });
              return { deliveryId, sessionId: childSessionId };
            },
            async cancelTurn(opened) {
              await agentRt.cancel(opened.address.sessionId);
            },
            async end({ sessions }) {
              await Promise.all(
                sessions.map((s) => agentRt.end(s.address.sessionId).catch(() => {})),
              );
            },
            async stopLate(opened) {
              await agentRt.end(opened.address.sessionId).catch(() => {});
            },
          };
    return {
      agentSessions,
      runId: () => runId,
      createHook: <T>(token = `eve:in-process:${runId}:${String(seq++)}`) => hooks.open<T>(token),
      createRemoteReplyHook: async <T>() =>
        hooks.open<T>(`eve:in-process-remote:${runId}:${String(seq++)}`),
      sleep: (ms) =>
        new Promise((resolve) => {
          const timer = setTimeout(resolve, Math.max(0, ms));
          timer.unref?.();
        }),
      async resumeHook(token, payload) {
        if (hooks.deliver(token, payload)) return;
        if (token.startsWith(OWNER_INBOX_PREFIX)) {
          const sessionId = token.slice(OWNER_INBOX_PREFIX.length);
          const batch =
            typeof payload === "object" &&
            payload !== null &&
            (payload as { readonly kind?: unknown }).kind === "workflow-batch" &&
            Array.isArray((payload as { readonly messages?: unknown }).messages)
              ? (payload as { readonly messages: readonly WorkflowToolRunMessage[] }).messages
              : [payload as WorkflowToolRunMessage | undefined];
          for (const msg of batch) {
            if (
              msg !== undefined &&
              (msg.kind === "started" ||
                msg.kind === "reply" ||
                msg.kind === "usage" ||
                msg.kind === "outcome" ||
                msg.kind === "agent-started" ||
                msg.kind === "agent-sent" ||
                (msg.kind === "request" && msg.request.kind === "ask") ||
                msg.kind === "withdraw")
            ) {
              await options.onWake(sessionId, toContinuationWake(msg));
            }
          }
        }
      },
      resolveWorkflow: (id) => FRAMEWORK_BODIES.get(id) ?? lookupCodeWorkflow(id),
    };
  };

  const port: WorkflowRunsPort = {
    async start(request) {
      const sessionId = request.sessionId;
      if (sessionId === undefined) {
        throw new Error("defineWorkflowTool requires an active sessionId.");
      }
      const existing = [...runs.entries()].find(
        ([, entry]) => entry.hookToken === request.hookToken,
      );
      if (existing !== undefined) {
        return { hookToken: request.hookToken, runId: existing[0] };
      }
      const runId = `wrun_in_process_${createUlid()}`;
      const currentAuth = request.auth.current as SessionAuthContext | null;
      const initiatorAuth = request.auth.initiator as SessionAuthContext | null;
      const turn = { id: request.turnId, sequence: request.sequence };
      const workflowInput: WorkflowToolRunInput = {
        agentContext: {
          agent: { id: sessionId, kind: "runtime" },
          agents: options.agentRuntime?.agents ?? {},
          ...(request.capabilities !== undefined && { capabilities: request.capabilities }),
          dynamicSelections: {},
          parent: { callId: request.callId, rootSessionId: sessionId, sessionId, turn },
          sandbox: { sessionId },
          trace: { originAudience: "private" },
        },
        callId: request.callId,
        entry: request.entry,
        ...(request.executeInput !== undefined && { executeInput: request.executeInput }),
        hookToken: request.hookToken,
        input: request.input,
        owner: { inbox: `${OWNER_INBOX_PREFIX}${sessionId}` },
        session: {
          auth: { current: currentAuth, initiator: initiatorAuth },
          id: sessionId,
          turn,
        },
        stepIndex: request.stepIndex,
        toolName: request.toolName,
        workflowId: request.workflowId,
      };
      const entry: { readonly hookToken: string; ended: boolean; finished?: Promise<void> } = {
        ended: false,
        hookToken: request.hookToken,
      };
      runs.set(runId, entry);
      const host = runHostFor(runId);
      entry.finished = withoutActiveContextScope(() =>
        runWithInProcessWorkflowHost(host, () => runWorkflowToolRun(workflowInput, host)),
      )
        .catch((error: unknown) => {
          logError(log, "in-process workflow tool run failed", error, {
            runId,
            toolName: request.toolName,
          });
        })
        .finally(() => {
          entry.ended = true;
        });
      return { hookToken: request.hookToken, runId };
    },
    async send(address: WorkflowRunAddress, command) {
      return hooks.deliver(address.hookToken, command);
    },
    async interrupt(address: WorkflowRunAddress) {
      hooks.deliver(address.hookToken, { kind: "interrupt" });
    },
    async stop(targets, stop, stopOptions) {
      const pending: Promise<void>[] = [];
      for (const { address } of targets) {
        hooks.deliver(address.hookToken, stop);
        const run = runs.get(address.runId);
        if (stopOptions?.waitForEnd === true && run?.finished !== undefined) {
          pending.push(run.finished);
        }
      }
      if (pending.length > 0) await Promise.all(pending);
    },
  };

  return {
    port,
    async close() {
      const pending: Promise<void>[] = [];
      for (const entry of runs.values()) {
        if (!entry.ended) {
          hooks.deliver(entry.hookToken, { kind: "end", reason: "runtime-closed" });
          if (entry.finished !== undefined) pending.push(entry.finished);
        }
      }
      if (pending.length > 0) await Promise.all(pending);
      hooks.closeAll();
      runs.clear();
    },
  };
}
