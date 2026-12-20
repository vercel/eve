import { randomUUID } from "node:crypto";

import type {
  RuntimeActionResultHookPayload,
  SubagentInteractionHookPayload,
} from "#channel/types.js";
import { readDynamicSubagentSelections } from "#execution/subagents/layer.js";
import { activeAlsContext } from "#context/container.js";
import { AuthKey, CapabilitiesKey, InitiatorAuthKey } from "#context/keys.js";
import { dynamicEntriesOf } from "#definitions/cached-slot.js";
import { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";
import {
  cancelRemoteAgentTurn,
  continueRemoteAgentSession,
  resolveRemoteAgentForAction,
  resolveRemoteAgentRequestHeaders,
  respondToRemoteAgentSession,
  startRemoteAgentSession,
} from "#execution/agent-sessions/remote.js";
import { isRemoteReplyHookToken, remoteReplyHookToken } from "#execution/callback-hook-tokens.js";
import { LiveStepScopeKey } from "#execution/core/step-session.js";
import { registerHost } from "#execution/hosts.js";
import { renderTaskReceipt, renderTaskSentReceipt } from "#execution/tasks/render.js";
import { createWorkflowCallbackUrl } from "#execution/workflow-callback-url.js";
import { CallbackBaseUrlKey } from "#harness/authorization.js";
import {
  acceptAnswers,
  askInteractions,
  openChild,
  withdrawInteractions,
} from "#harness/session-machine/transitions.js";
import { defineResumableTool, signalExternalHook } from "#hosts/fenced/durable-tools.js";
import { createEveCallbackRoutePath } from "#protocol/routes.js";
import type { InteractionOpenedData } from "#protocol/session-events/families/interaction.js";
import type { Answer } from "#protocol/session-events/families/response.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import type { RuntimeSubagentRegistry } from "#compiler/resolve/graph-types.js";
import type { ResolvedRuntimeRemoteAgentNode } from "#compiler/types.js";
import type { RemoteAgentCredentials } from "#subagents/dynamic-remote-agent-config.js";
import { isObject } from "#shared/guards.js";
import type { TokenUsage } from "#shared/token-usage.js";

type RemoteCallbackPayload = RuntimeActionResultHookPayload | SubagentInteractionHookPayload;

interface ActiveRemoteSession {
  readonly callbackBaseUrl: string;
  readonly childSessionId: string;
  readonly earlierProtocol?: number;
  readonly headers: Record<string, string>;
  readonly mirroredIds: Map<string, string>;
  readonly nodeId: string;
  readonly parentSessionId: string;
  readonly queue: RemoteCallbackPayload[];
  readonly remote: ResolvedRuntimeRemoteAgentNode;
  readonly replyTo: string;
  readonly target: string;
  hookToken: string;
}

const remoteSessions = new Map<string, ActiveRemoteSession>();
const waitersByReplyTo = new Map<string, ActiveRemoteSession>();
let remoteHostRegistered = false;

function isRemoteCallbackPayload(value: unknown): value is RemoteCallbackPayload {
  return (
    isObject(value) &&
    (value.kind === "runtime-action-result" || value.kind === "subagent-interaction")
  );
}

function ensureRemoteCallbackHost(): void {
  if (remoteHostRegistered) return;
  remoteHostRegistered = true;
  registerHost({
    cancelRun: () => undefined,
    deliver: async (token, payload) => {
      if (!isRemoteReplyHookToken(token)) return undefined;
      const waiter = waitersByReplyTo.get(token);
      if (waiter === undefined) return undefined;
      if (isRemoteCallbackPayload(payload)) {
        waiter.queue.push(payload);
        signalExternalHook(waiter.hookToken, waiter.parentSessionId);
        return "delivered";
      }
      return undefined;
    },
    runEnded: () => undefined,
  });
}

const remoteSubagentInputSchema = builtinJsonSchema(
  objectSchema(
    {
      message: { description: "Self-contained instructions for the agent.", type: "string" },
      prompt: { type: "string" },
      taskId: { type: "string" },
    } as never,
    [],
  ),
);

export function createRemoteSubagentResumableTool(options: {
  readonly deferred?: boolean;
  readonly description: string;
  readonly dynamic?: boolean;
  readonly name: string;
  readonly nodeId: string;
  readonly subagentRegistry: Pick<RuntimeSubagentRegistry, "subagentsByNodeId">;
}) {
  const { deferred, description, name, nodeId, subagentRegistry } = options;
  return defineResumableTool<
    { readonly message?: string; readonly prompt?: string; readonly taskId?: string },
    {
      readonly holdsTurn?: true;
      readonly keepTaskOpen: true;
      readonly reuseTask?: true;
      readonly taskId: string;
      readonly taskKind: "agent";
    }
  >({
    ...(deferred === true && { visibility: "deferred" as const }),
    description,
    detaches: true,
    inputSchema: remoteSubagentInputSchema,
    onCancel: async (state, ctx) => {
      const taskId = state?.taskId;
      const active = taskId !== undefined ? remoteSessions.get(taskId) : undefined;
      if (
        active !== undefined &&
        (ctx.sessionId === undefined || active.parentSessionId === ctx.sessionId)
      ) {
        waitersByReplyTo.delete(active.replyTo);
        remoteSessions.delete(taskId!);
        await cancelRemoteAgentTurn({
          remote: active.remote,
          sessionId: active.childSessionId,
        }).catch(() => undefined);
      }
      return {
        isError: true,
        output: "The remote subagent call was cancelled before it finished.",
      };
    },
    onSteer: "keep",
    resume: async (state, _ev, ctx) => {
      const active = remoteSessions.get(state.taskId);
      if (active === undefined) {
        return { done: `Remote subagent "${name}" session state was lost.`, isError: true };
      }
      const als = activeAlsContext();
      const liveEnv = als?.get(LiveStepScopeKey);
      const store = liveEnv?.store;

      if (store !== undefined && active.mirroredIds.size > 0) {
        const view = store.view();
        const tables = view.projection.view;
        const responsesToForward: Answer[] = [];
        const acceptedRows = [];
        for (const [parentId, remoteId] of active.mirroredIds.entries()) {
          const row = tables.interactions[parentId];
          if (row?.status !== "open") {
            active.mirroredIds.delete(parentId);
            continue;
          }
          const standing = Object.values(tables.responses).find(
            (r) => r.interactionId === parentId && r.status === "admitted",
          );
          if (standing === undefined) continue;
          acceptedRows.push(standing);
          const val = standing.value;
          responsesToForward.push({
            interactionId: remoteId,
            ...(val?.optionId !== undefined && { optionId: val.optionId }),
            ...(val?.text !== undefined && { text: val.text }),
          });
          active.mirroredIds.delete(parentId);
        }
        if (responsesToForward.length > 0) {
          await store.apply(acceptAnswers(store.view(), acceptedRows));
          const auth = als?.get(AuthKey) ?? null;
          await respondToRemoteAgentSession({
            auth,
            headers: active.headers,
            remote: {
              ...(active.earlierProtocol !== undefined && {
                earlierProtocol: active.earlierProtocol,
              }),
              ...(active.remote.forwardPrincipal && { forwardPrincipal: true }),
              name,
              sessionId: active.childSessionId,
              url: active.remote.url,
            },
            responses: responsesToForward,
          });
        }
      }

      while (active.queue.length > 0) {
        const item = active.queue.shift()!;
        if (item.kind === "subagent-interaction") {
          if (store !== undefined) {
            const toOpen: InteractionOpenedData[] = [];
            const toWithdraw: string[] = [];
            for (const event of item.events) {
              const parentId = `${state.taskId}/${event.data.interactionId}`;
              if (event.type === "interaction.opened") {
                if (store.view().projection.view.interactions[parentId] === undefined) {
                  active.mirroredIds.set(parentId, event.data.interactionId);
                  const signIn = event.data.request.signIn;
                  const request =
                    signIn === undefined
                      ? event.data.request
                      : {
                          ...event.data.request,
                          signIn: {
                            name: signIn.name,
                            ...(signIn.url !== undefined && { url: signIn.url }),
                          },
                        };
                  toOpen.push({
                    interactionId: parentId,
                    origin: {
                      ...(event.data.origin !== undefined && event.data.origin),
                      interactionId: event.data.interactionId,
                      sessionId: active.childSessionId,
                    },
                    request,
                    subject: { callId: ctx.callId },
                  });
                }
              } else if (event.type === "interaction.settled") {
                active.mirroredIds.delete(parentId);
                if (store.view().projection.view.interactions[parentId]?.status === "open") {
                  toWithdraw.push(parentId);
                }
              }
            }
            if (toOpen.length > 0) {
              await store.apply(askInteractions(store.view(), toOpen));
            }
            if (toWithdraw.length > 0) {
              await store.apply(withdrawInteractions(store.view(), toWithdraw, "remote-settled"));
            }
          }
          continue;
        }
        if (item.kind === "runtime-action-result") {
          const result = item.results[0];
          if (store !== undefined && active.mirroredIds.size > 0) {
            const openIds = [...active.mirroredIds.keys()].filter(
              (id) => store.view().projection.view.interactions[id]?.status === "open",
            );
            active.mirroredIds.clear();
            if (openIds.length > 0) {
              await store.apply(withdrawInteractions(store.view(), openIds, "remote-settled"));
            }
          }
          if (result === undefined) {
            return { done: "Remote subagent finished without a result." };
          }
          const usage = (result as { readonly usage?: TokenUsage }).usage;
          if (result.kind === "subagent-result" && "outcome" in result) {
            const res = result.outcome.result;
            if (res.kind === "failed") {
              const errMsg =
                typeof res.error === "string"
                  ? res.error
                  : isObject(res.error) && typeof res.error.message === "string"
                    ? res.error.message
                    : "Remote subagent failed.";
              return {
                done: errMsg,
                isError: true,
                ...(usage !== undefined && { usage }),
              };
            }
            const out =
              res.kind === "succeeded"
                ? typeof res.output === "string"
                  ? res.output
                  : res.output !== undefined
                    ? JSON.stringify(res.output)
                    : ""
                : "";
            return {
              done: out,
              ...(usage !== undefined && { usage }),
            };
          }
          if ("error" in result) {
            const err = result.error;
            const errMsg =
              typeof err === "string"
                ? err
                : isObject(err) && typeof err.message === "string"
                  ? err.message
                  : "Remote subagent failed.";
            return {
              done: errMsg,
              isError: true,
              ...(usage !== undefined && { usage }),
            };
          }
          return { done: "" };
        }
      }

      const openMirrorIds =
        store !== undefined
          ? openInteractions(store.view().projection.view)
              .map((row) => row.interactionId)
              .filter((id) => active.mirroredIds.has(id))
          : [];
      return {
        state,
        wait: {
          hook: active.hookToken,
          ...(openMirrorIds.length > 0 && { interactionIds: openMirrorIds }),
        },
      };
    },
    start: async ({ message, prompt, taskId: requestedTaskId }, ctx) => {
      ensureRemoteCallbackHost();
      const text = message ?? prompt;
      if (typeof text !== "string" || text.length === 0) {
        throw new Error(`Subagent "${name}" requires a non-empty message.`);
      }
      const als = activeAlsContext();
      const liveEnv = als?.get(LiveStepScopeKey);
      const store = liveEnv?.store;
      const parentSessionId = ctx.sessionId ?? store?.session().sessionId ?? "session";
      const callbackBaseUrl = als?.get(CallbackBaseUrlKey);
      if (!callbackBaseUrl) {
        throw new Error(`Remote subagent "${name}" requires a callback base URL.`);
      }
      const currentAuth = als?.get(AuthKey);
      const initiatorAuth = als?.get(InitiatorAuthKey);
      const capabilities = als?.get(CapabilitiesKey) ?? { requestInput: true };

      const dynamicSelection =
        als !== undefined ? readDynamicSubagentSelections(als)[nodeId] : undefined;
      let dynamicCredentials: RemoteAgentCredentials | undefined;
      if (dynamicSelection?.kind === "remote") {
        const liveCreds =
          als !== undefined
            ? (dynamicEntriesOf(als, "subagent").find((e) => e.id === `subagent:${nodeId}`)
                ?.live as RemoteAgentCredentials | undefined)
            : undefined;
        if (liveCreds !== undefined) dynamicCredentials = liveCreds;
      }

      const remote = resolveRemoteAgentForAction({
        ...(dynamicCredentials !== undefined && { credentials: dynamicCredentials }),
        ...(dynamicSelection?.kind === "remote" && {
          dynamicRemoteAgent: dynamicSelection.remoteAgent,
        }),
        nodeId,
        registry: subagentRegistry.subagentsByNodeId,
        remoteAgentName: name,
      });

      const existing =
        requestedTaskId !== undefined ? remoteSessions.get(requestedTaskId) : undefined;
      if (existing !== undefined) {
        if (existing.parentSessionId !== parentSessionId) {
          throw new Error(`Unknown remote subagent task "${requestedTaskId}".`);
        }
        if (existing.target !== name) {
          throw new Error(
            `Child session "${requestedTaskId}" belongs to "${existing.target}", not "${name}".`,
          );
        }
        const hookToken = `eve:remote-subagent:${requestedTaskId}:${ctx.callId}`;
        existing.hookToken = hookToken;
        await continueRemoteAgentSession({
          auth: currentAuth ?? null,
          callback: {
            callId: ctx.callId,
            subagentName: name,
            token: existing.replyTo,
            url: createWorkflowCallbackUrl(
              existing.callbackBaseUrl,
              createEveCallbackRoutePath(existing.replyTo),
            ),
          },
          earlierProtocol: existing.earlierProtocol,
          idempotencyKey: `remote:${requestedTaskId}:${ctx.callId}`,
          message: text,
          remote,
          sessionId: existing.childSessionId,
        });
        return {
          detach: {
            receipt: renderTaskSentReceipt(requestedTaskId!),
            state: {
              holdsTurn: true,
              keepTaskOpen: true,
              reuseTask: true,
              taskId: requestedTaskId!,
              taskKind: "agent",
            },
            wait: { hook: hookToken },
          },
        };
      }

      const taskId = requestedTaskId ?? ctx.callId;
      const replyTo = remoteReplyHookToken(randomUUID());
      const hookToken = `eve:remote-subagent:${taskId}:${ctx.callId}`;
      const headers = await resolveRemoteAgentRequestHeaders(remote);
      const active: ActiveRemoteSession = {
        callbackBaseUrl,
        childSessionId: "",
        headers,
        hookToken,
        mirroredIds: new Map(),
        nodeId,
        parentSessionId,
        queue: [],
        remote,
        replyTo,
        target: name,
      };
      waitersByReplyTo.set(replyTo, active);

      let started;
      try {
        started = await startRemoteAgentSession({
          action: {
            callId: ctx.callId,
            description,
            input: { message: text },
            kind: "remote-agent-call",
            name,
            nodeId,
            remoteAgentName: name,
          },
          auth: currentAuth,
          callbackBaseUrl,
          capabilities,
          initiatorAuth,
          operationId: `remote:${taskId}:${ctx.callId}`,
          parent: {
            continuationToken: replyTo,
          },
          remote,
          session: { continuationToken: replyTo },
        });
      } catch (error) {
        waitersByReplyTo.delete(replyTo);
        throw error;
      }

      const mutable = active as {
        childSessionId: string;
        earlierProtocol?: number;
      };
      mutable.childSessionId = started.sessionId;
      if (started.earlierProtocol !== undefined) mutable.earlierProtocol = started.earlierProtocol;
      remoteSessions.set(taskId, active);

      if (store !== undefined) {
        const turnId = store.position().turnId;
        if (turnId !== undefined && !store.view().projection.view.children[started.sessionId]) {
          await store.apply({
            ...openChild(
              {
                name,
                owner: { callId: ctx.callId },
                sessionId: started.sessionId,
                stream: `/eve/v1/session/${encodeURIComponent(started.sessionId)}/stream`,
              },
              { taskId, turnId },
            ),
            turn: store.view().turn,
          });
        }
      }

      return {
        detach: {
          receipt: renderTaskReceipt({ id: taskId, resumable: true, tool: name }),
          state: {
            holdsTurn: true,
            keepTaskOpen: true,
            taskId,
            taskKind: "agent",
          },
          wait: { hook: hookToken },
        },
      };
    },
  });
}
