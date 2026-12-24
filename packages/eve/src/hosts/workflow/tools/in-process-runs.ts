import type {
  RelayedInteractionEvent,
  RuntimeActionResultHookPayload,
  SubagentInteractionHookPayload,
} from "#channel/types.js";
import { withoutActiveContextScope } from "#context/container.js";
import type { WorkflowRunAddress, WorkflowRunsPort } from "#context/core-host.js";
import { createLogger, logError } from "#context/logging.js";
import { registerHost } from "#execution/hosts.js";
import type { AgentSessionModelSelection } from "#tools/workflow-definition.js";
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

export interface InProcessWorkflowAgentTurnResult {
  readonly data?: unknown;
  readonly error?: unknown;
  readonly interactions?: readonly RelayedInteractionEvent[];
  readonly reply?: string;
  readonly status: string;
  readonly usage?: TokenUsage;
}

export interface InProcessWorkflowAgentRuntime {
  readonly agents?: Readonly<Record<string, { readonly description: string }>>;
  send(
    sessionId: string,
    message: MessageContent,
    options?: {
      readonly auth?: SessionAuthContext | null;
      readonly model?: AgentSessionModelSelection;
      readonly name?: string;
      readonly outputSchema?: JsonObject;
    },
  ): Promise<InProcessWorkflowAgentTurnResult>;
  respond?(
    sessionId: string,
    answers: readonly {
      readonly interactionId: string;
      readonly optionId?: string;
      readonly text?: string;
    }[],
    options?: { readonly auth?: SessionAuthContext | null },
  ): Promise<InProcessWorkflowAgentTurnResult>;
  cancel(sessionId: string, name?: string): Promise<void>;
  end(sessionId: string, name?: string): Promise<void>;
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

const MAX_COMPLETED_HOOK_TOKENS = 1024;

export function createInProcessWorkflowRunsPort(options: {
  readonly agentRuntime?: InProcessWorkflowAgentRuntime;
  readonly onWake: (sessionId: string, wake: ContinuationWakePayload) => Promise<void> | void;
}): { readonly port: WorkflowRunsPort; close(): Promise<void> } {
  const hooks = createHookBroker();
  const unregisterHost = registerHost({
    cancelRun: () => undefined,
    deliver: async (token, payload) => (hooks.deliver(token, payload) ? "delivered" : undefined),
    runEnded: () => undefined,
  });
  const runs = new Map<
    string,
    {
      readonly hookToken: string;
      readonly sessionId: string;
      ended: boolean;
      finished?: Promise<void>;
    }
  >();
  const activeByHookToken = new Map<string, string>();
  const completedByHookToken = new Map<string, string>();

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
        readonly model?: AgentSessionModelSelection;
        readonly name: string;
        readonly outputSchema?: JsonObject;
        readonly replyId?: string;
        readonly replyTo: string;
      },
    ): string => {
      const deliveryId = `wf_del_${createUlid()}`;
      if (agentRt === undefined) return deliveryId;
      void withoutActiveContextScope(async () => {
        let turn = await agentRt.send(childSessionId, input.message as MessageContent, {
          auth: input.auth.current,
          name: input.name,
          ...(input.model !== undefined && { model: input.model }),
          ...(input.outputSchema !== undefined && { outputSchema: input.outputSchema }),
        });
        const addUsage = (a: TokenUsage, b: TokenUsage | undefined): TokenUsage =>
          b === undefined
            ? a
            : {
                cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
                cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
                inputTokens: a.inputTokens + b.inputTokens,
                outputTokens: a.outputTokens + b.outputTokens,
              };
        let totalUsage: TokenUsage = addUsage(ZERO_USAGE, turn.usage);
        while (
          turn.status === "awaiting-input" &&
          turn.interactions !== undefined &&
          turn.interactions.length > 0 &&
          agentRt.respond !== undefined
        ) {
          const answerToken = `eve:in-process-child-ask:${runId}:${String(seq++)}`;
          const answerHook = hooks.open<{
            readonly kind?: string;
            readonly requestId?: string;
            readonly responderAuth?: SessionAuthContext | null;
            readonly response?: {
              readonly optionId?: string;
              readonly status?: string;
              readonly text?: string;
            };
          }>(answerToken);
          const relayPayload: SubagentInteractionHookPayload = {
            callId: input.callId ?? input.key,
            childSessionId,
            events: turn.interactions,
            kind: "subagent-interaction",
            route: {
              childContinuationToken: `subagent:${childSessionId}`,
              childSessionInbox: { inbox: answerToken, sessionId: childSessionId },
            },
            subagentName: input.name,
          };
          hooks.deliver(input.replyTo, relayPayload);
          const answers: Array<{
            readonly interactionId: string;
            readonly optionId?: string;
            readonly text?: string;
          }> = [];
          let responderAuth: SessionAuthContext | null | undefined;
          const expectedIds = new Set(turn.interactions.map((event) => event.data.interactionId));
          try {
            for await (const decision of answerHook) {
              if (decision?.kind === "answer" && typeof decision.requestId === "string") {
                if (decision.responderAuth !== undefined) responderAuth = decision.responderAuth;
                answers.push({
                  interactionId: decision.requestId,
                  ...(decision.response?.optionId !== undefined && {
                    optionId: decision.response.optionId,
                  }),
                  ...(decision.response?.text !== undefined && { text: decision.response.text }),
                });
                expectedIds.delete(decision.requestId);
                if (expectedIds.size === 0) break;
              } else {
                break;
              }
            }
          } finally {
            await answerHook.dispose();
          }
          if (answers.length === 0) break;
          turn = await agentRt.respond(
            childSessionId,
            answers,
            responderAuth !== undefined ? { auth: responderAuth } : { auth: input.auth.current },
          );
          totalUsage = addUsage(totalUsage, turn.usage);
        }
        return { ...turn, usage: totalUsage };
      })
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
                  usageDelta: turn.usage ?? ZERO_USAGE,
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
              await agentRt.cancel(opened.address.sessionId, opened.address.name);
            },
            async end({ sessions }) {
              await Promise.all(
                sessions.map((s) =>
                  agentRt.end(s.address.sessionId, s.address.name).catch(() => {}),
                ),
              );
            },
            async stopLate(opened) {
              await agentRt.end(opened.address.sessionId, opened.address.name).catch(() => {});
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
          const MAX_TIMEOUT_MS = 2_147_483_647;
          const deadline = Date.now() + Math.max(0, ms);
          const schedule = () => {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              resolve();
              return;
            }
            const timer = setTimeout(schedule, Math.min(remaining, MAX_TIMEOUT_MS));
            timer.unref?.();
          };
          schedule();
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
                (msg.kind === "request" &&
                  (msg.request.kind === "ask" || msg.request.kind === "relay")) ||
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
      const existingRunId =
        activeByHookToken.get(request.hookToken) ?? completedByHookToken.get(request.hookToken);
      if (existingRunId !== undefined) {
        return { hookToken: request.hookToken, runId: existingRunId };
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
      const entry: {
        readonly hookToken: string;
        readonly sessionId: string;
        ended: boolean;
        finished?: Promise<void>;
      } = {
        ended: false,
        hookToken: request.hookToken,
        sessionId,
      };
      runs.set(runId, entry);
      activeByHookToken.set(request.hookToken, runId);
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
          runs.delete(runId);
          activeByHookToken.delete(request.hookToken);
          completedByHookToken.set(request.hookToken, runId);
          if (completedByHookToken.size > MAX_COMPLETED_HOOK_TOKENS) {
            const oldest = completedByHookToken.keys().next().value;
            if (oldest !== undefined) completedByHookToken.delete(oldest);
          }
        });
      return { hookToken: request.hookToken, runId };
    },
    async send(address: WorkflowRunAddress, command) {
      let delivered: unknown = command;
      if (command.kind === "call") {
        const run = runs.get(address.runId);
        const sessionId = run?.sessionId ?? address.runId;
        const raw = command as {
          readonly auth?: unknown;
          readonly call?: unknown;
          readonly callId?: string;
          readonly executeInput?: unknown;
          readonly input?: unknown;
          readonly sequence?: number;
          readonly stepIndex?: number;
          readonly turnId?: string;
        };
        if (raw.call === undefined && typeof raw.callId === "string") {
          delivered = {
            call: {
              agentContext: {
                agent: { id: sessionId, kind: "runtime" },
                agents: options.agentRuntime?.agents ?? {},
                dynamicSelections: {},
                parent: {
                  callId: raw.callId,
                  rootSessionId: sessionId,
                  sessionId,
                  turn: { id: raw.turnId ?? "turn_0", sequence: raw.sequence ?? 0 },
                },
                sandbox: { sessionId },
                trace: { originAudience: "private" },
              },
              auth: raw.auth ?? { current: null, initiator: null },
              callId: raw.callId,
              ...(raw.executeInput !== undefined && { executeInput: raw.executeInput }),
              input: raw.input ?? {},
              sequence: raw.sequence ?? 0,
              stepIndex: raw.stepIndex ?? 0,
              turnId: raw.turnId ?? "turn_0",
            },
            kind: "call",
          };
        }
      }
      return hooks.deliver(address.hookToken, delivered);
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
      unregisterHost();
      const pending: Promise<void>[] = [];
      for (const entry of runs.values()) {
        if (!entry.ended) {
          hooks.deliver(entry.hookToken, { kind: "end", reason: "runtime-closed" });
          if (entry.finished !== undefined) pending.push(entry.finished);
        }
      }
      if (pending.length > 0) {
        hooks.closeAll();
        await Promise.all(pending);
      } else {
        hooks.closeAll();
      }
      runs.clear();
      activeByHookToken.clear();
      completedByHookToken.clear();
    },
  };
}
