import { relayEvent } from "#channel/relay-event.js";
import type {
  DeliverHookPayload,
  DeliverPayload,
  SessionAuthContext,
  SubagentInteractionHookPayload,
  TurnCaller,
} from "#channel/types.js";
import {
  RemoteAgentSessionGoneError,
  resolveRemoteAgentStreamHeaders,
  respondToRemoteAgentSession,
} from "#execution/agent-sessions/remote.js";
import type { OpenedAgentSession } from "#execution/agent-sessions/start.js";
import type { RemoteChildBinding } from "#execution/child-binding.js";
import {
  registerInProcessRemoteBinding,
  resumeRoutedHook,
  resumeRoutedSessionInbox,
  sessionSignInCallbacks,
  signInDelivery,
} from "#execution/hosts.js";
import {
  callsBackFor,
  ownCallbacks,
  settleSignIns,
  signInsAnswered,
  signInsEnded,
  type SignInAnswer,
  type SignInEnding,
} from "#execution/hitl/sign-in-callbacks.js";
import { postSessionCallbackRequest } from "#execution/session-callback-request.js";
import { principalOf } from "#execution/session/delivery-facts.js";
import {
  isActiveWorkflowTaskRun,
  isContinuationWakeMessage,
  toContinuationWake,
  type WorkflowToolWakeMessage,
} from "#execution/tools/workflow/continuation-state.js";
import type {
  WorkflowToolAskRequest,
  WorkflowToolRunAnswer,
  WorkflowToolRunControlMessage,
  WorkflowToolRunMessage,
  WorkflowToolRunMessageBatch,
  WorkflowToolRunRequestMessage,
} from "#execution/tools/workflow/messages.js";
import { resumeHookWherever } from "#execution/tools/workflow/resume-hook.js";
import { callProgress } from "#harness/call-facts.js";
import { readHitlState } from "#harness/hitl/index.js";
import type { Relay } from "#harness/hitl/relays.js";
import { applyTransition, sessionView, unchangedBy } from "#harness/session-machine/commit.js";
import {
  forwardedShareId,
  openChild,
  recordChildSent,
  relay,
  relayedMirror,
  routeAnswer,
} from "#harness/session-machine/host-transitions.js";
import { finishRun } from "#harness/session-machine/transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { announceWaiting } from "#harness/session-machine/waiting.js";
import { copyView } from "#protocol/session-projection/fold.js";
import {
  hasDeliverableParentContent,
  isStaleRelayedOrBudgetAnswer,
  staleRelayedAnswerReason,
} from "#kernel/relay.js";
import {
  REMOTE_CALLBACK_NOT_PENDING,
  REMOTE_CALLBACK_NOT_PENDING_MESSAGE,
  V26_INPUT_REMOTE_AGENT_PROTOCOL,
} from "#protocol/remote-agent-protocol.js";
import {
  createEveSessionStreamRoutePath,
  createEveSubagentStreamRoutePath,
} from "#protocol/routes.js";
import type { DeliverySource } from "#protocol/session-events/families/delivery.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import type { ResponseSubmittedData } from "#protocol/session-events/families/response.js";
import { activeTurn, interactionOwner } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { waiting } from "#protocol/session-projection/ui-selectors.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import type { RuntimeSubagentChildResult } from "#shared/action-types.js";
import type { Answer } from "#shared/input.js";
import { isObject } from "#shared/guards.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";
import { isHookNotFound, isRunTargetGone } from "#shared/run-errors.js";
import { sessionCommandHookToken } from "#shared/session-inbox-address.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { routeDeliverPayload } from "#subagents/hitl-proxy.js";
import { protocolTwoAnswersSettledOnForward } from "#backcompat/v26/protocol-two-callback.js";
import type { RuntimeBackend } from "./internal.js";
import type { EveRuntime } from "./types.js";

const ZERO_TOKEN_USAGE: TokenUsage = {
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
};

const WORKFLOW_MESSAGE_KINDS = new Set([
  "agent-sent",
  "agent-started",
  "outcome",
  "reply",
  "report",
  "request",
  "started",
  "usage",
  "withdraw",
]);

export function extractWorkflowRunMessages(
  payload: unknown,
): readonly WorkflowToolRunMessage[] | undefined {
  if (!isObject(payload) || typeof payload.kind !== "string") return undefined;
  const record: object = payload;
  if (payload.kind === "workflow-batch" && Array.isArray(payload.messages)) {
    return (record as WorkflowToolRunMessageBatch).messages;
  }
  if (WORKFLOW_MESSAGE_KINDS.has(payload.kind)) {
    return [record as WorkflowToolRunMessage];
  }
  return undefined;
}

function buildWorkflowAskPayload(
  message: WorkflowToolRunRequestMessage & { readonly request: WorkflowToolAskRequest },
): SubagentInteractionHookPayload {
  const { from, replyTo } = message;
  const authored = message.request.request;
  if (typeof authored.prompt !== "string" || authored.prompt.length === 0) {
    throw new TypeError("A workflow tool run request needs a non-empty `prompt`.");
  }
  const request: { -readonly [K in keyof InteractionRequest]: InteractionRequest[K] } = {
    kind: "question",
    prompt: authored.prompt,
  };
  if (authored.allowFreeform !== undefined) request.allowFreeform = authored.allowFreeform;
  if (authored.display !== undefined) request.display = authored.display;
  if (authored.title !== undefined) request.title = authored.title;
  if (authored.options !== undefined) request.options = [...authored.options];
  if (authored.initialOptionId !== undefined) request.initialOptionId = authored.initialOptionId;
  return {
    callId: from.callId,
    childSessionId: from.runId,
    events: [
      relayEvent("interaction.opened", {
        interactionId: replyTo,
        origin: {
          call: { callId: from.callId, input: from.input, name: from.toolName },
          interactionId: replyTo,
          sessionId: from.runId,
        },
        request,
        subject: { callId: from.callId },
      }),
    ],
    kind: "subagent-interaction",
    route: { childContinuationToken: replyTo },
    subagentName: from.toolName,
  };
}

function relayedAnswers(
  tables: SessionView,
  payload: SubagentInteractionHookPayload,
): readonly SignInAnswer[] {
  return payload.events.flatMap((event) => {
    if (event.type !== "interaction.settled") return [];
    const { interactionId, outcome } = event.data;
    if (outcome !== "accepted" && outcome !== "declined") return [];
    const answered = relayedMirror(tables, payload, interactionId);
    const signIn = answered?.request.signIn;
    if (answered?.status !== "open" || signIn === undefined) return [];
    return [{ interactionId, outcome, signIn }];
  });
}

function relayedEndings(
  tables: SessionView,
  payload: SubagentInteractionHookPayload,
): readonly SignInEnding[] {
  return payload.events.flatMap((event) => {
    if (event.type !== "interaction.settled") return [];
    const { interactionId, outcome } = event.data;
    if (outcome === "accepted" || outcome === "declined") return [];
    const ended = relayedMirror(tables, payload, interactionId);
    if (ended?.status !== "open" || ended.request.signIn === undefined) return [];
    return [{ interactionId, reason: event.data.reason ?? outcome }];
  });
}

function isGoneError(error: unknown): boolean {
  if (isRunTargetGone(error) || isHookNotFound(error)) return true;
  if (error instanceof RemoteAgentSessionGoneError) return true;
  const status = isObject(error) ? Reflect.get(error, "status") : undefined;
  return status === 404 || status === 409 || status === 410;
}

export async function deliverWorkflowRunMessages(input: {
  readonly backend: RuntimeBackend;
  readonly messages: readonly WorkflowToolRunMessage[];
  readonly sessionId: string;
  readonly stopLate: (opened: OpenedAgentSession) => Promise<void>;
}): Promise<void> {
  const { backend, messages, sessionId, stopLate } = input;
  const wakes: WorkflowToolWakeMessage[] = [];
  const sideMessages: WorkflowToolRunMessage[] = [];
  const outcomeRunIds = new Set<string>();

  for (const message of messages) {
    if (isContinuationWakeMessage(message)) {
      wakes.push(message);
      if (message.kind === "outcome") outcomeRunIds.add(message.from.runId);
    } else {
      sideMessages.push(message);
    }
  }

  if ((sideMessages.length > 0 || outcomeRunIds.size > 0) && backend.runControl !== undefined) {
    const postCommitResumes: string[] = [];
    const lateStops: OpenedAgentSession[] = [];
    await backend.runControl(sessionId, {
      kind: "commit",
      apply: async ({ publish, session, view }) => {
        const before = copyView(view().projection.view);
        let current = session;
        const currentView = () => sessionView(view().projection, current.state);
        for (const message of sideMessages) {
          const { from } = message;
          const ended =
            from.taskId !== undefined &&
            !isActiveWorkflowTaskRun(current.state, from.taskId, from.runId);
          if (message.kind === "report") {
            if (ended) continue;
            const call = view().projection.view.calls[from.callId];
            if (call !== undefined && call.status !== "settled") {
              await publish(callProgress(from.callId, message.update));
            }
            continue;
          }
          if (message.kind === "agent-started") {
            if (ended) {
              lateStops.push({
                address: message.session,
                context: message.context,
                key: from.runId,
              });
              continue;
            }
            const stream =
              message.session.kind === "remote"
                ? createEveSubagentStreamRoutePath({
                    callId: from.callId,
                    childSessionId: message.session.sessionId,
                    parentSessionId: sessionId,
                  })
                : createEveSessionStreamRoutePath(message.session.sessionId);
            if (message.session.kind === "remote") {
              const binding: { -readonly [K in keyof RemoteChildBinding]: RemoteChildBinding[K] } =
                {
                  callId: from.callId,
                  childSessionId: message.session.sessionId,
                  name: message.session.name,
                  streamPath: stream,
                  url: message.session.url,
                };
              if (message.session.resolverId !== undefined)
                binding.resolverId = message.session.resolverId;
              if (message.session.dynamicBinding !== undefined) {
                binding.dynamicBinding = parseJsonValue(message.session.dynamicBinding);
              }
              if (message.session.earlierProtocol !== undefined) {
                binding.earlierProtocol = message.session.earlierProtocol;
              }
              registerInProcessRemoteBinding(sessionId, binding.childSessionId, binding);
            }
            current = await applyTransition(
              current,
              unchangedBy(
                openChild(
                  {
                    name: message.session.name,
                    owner: { callId: from.callId },
                    sessionId: message.session.sessionId,
                    stream,
                  },
                  { taskId: from.taskId, turnId: from.turnId },
                ),
                currentView().turn,
              ),
              publish,
            );
            continue;
          }
          if (message.kind === "agent-sent") {
            if (ended) continue;
            current = await applyTransition(
              current,
              unchangedBy(
                recordChildSent(
                  {
                    callId: from.callId,
                    childDeliveryId: message.deliveryId,
                    sessionId: message.sessionId,
                  },
                  { taskId: from.taskId, turnId: from.turnId },
                ),
                currentView().turn,
              ),
              publish,
            );
            continue;
          }
          if (message.kind === "request") {
            if (ended) continue;
            const callbacks = sessionSignInCallbacks(sessionId);
            const own =
              callbacks === undefined
                ? undefined
                : ownCallbacks(sessionId, callbacks.callbackBaseUrl);
            const hookPayload =
              message.request.kind === "relay"
                ? message.request.event
                : buildWorkflowAskPayload({ ...message, request: message.request });
            if (message.request.kind === "relay" && callbacks !== undefined && own !== undefined) {
              const tables = view().projection.view;
              await settleSignIns(signInDelivery(callbacks.deliver), [
                ...relayedAnswers(tables, hookPayload).flatMap((answer) =>
                  signInsAnswered(tables, answer, own),
                ),
                ...relayedEndings(tables, hookPayload).flatMap((ending) =>
                  signInsEnded(tables, ending, own),
                ),
              ]);
            }
            current = await applyTransition(
              current,
              relay(currentView(), {
                callsBack: own === undefined ? undefined : callsBackFor(own),
                payload: hookPayload,
                relays: readHitlState(current.state).relays,
                runId: from.runId,
                ...(message.request.kind === "ask" && {
                  workflowAsk: { control: message.request.control },
                }),
              }),
              publish,
            );
            if (
              message.request.kind === "relay" &&
              message.request.event.childSessionId === from.runId
            ) {
              postCommitResumes.push(message.replyTo);
            }
            continue;
          }
          if (message.kind === "withdraw") {
            const decision: WorkflowToolRunControlMessage = {
              kind: "withdrawn",
              requestId: message.replyTo,
            };
            await resumeRoutedHook(message.control, decision).catch((error) => {
              if (!isGoneError(error)) throw error;
            });
            const requestIds = [...readHitlState(current.state).relays]
              .filter(
                ([requestId, route]) =>
                  requestId === message.replyTo &&
                  route.workflowAsk !== undefined &&
                  route.runId === from.runId,
              )
              .map(([id]) => id);
            if (requestIds.length > 0) {
              current = await applyTransition(
                current,
                finishRun(currentView(), { requestIds }),
                publish,
              );
            }
          }
        }
        if (outcomeRunIds.size > 0) {
          const requestIds = [...readHitlState(current.state).relays]
            .filter(([, route]) => route.runId !== undefined && outcomeRunIds.has(route.runId))
            .map(([id]) => id);
          if (requestIds.length > 0) {
            current = await applyTransition(
              current,
              finishRun(currentView(), { requestIds }),
              publish,
            );
          }
        }
        const announced = announceWaiting(before, view().projection.view);
        if (announced.length > 0) await publish(announced);
        return current;
      },
    });
    for (const token of postCommitResumes) {
      await resumeHookWherever(token, null, { ifPresent: true }).catch(() => undefined);
    }
    for (const late of lateStops) {
      await stopLate(late).catch(() => undefined);
    }
  }

  if (wakes.length > 0) {
    await backend.deliverStepInput(sessionId, {
      continuationWakes: wakes.map(toContinuationWake),
      detached: true,
    });
  }
}

function remoteAnswersOf(tables: SessionView, answers: readonly Answer[]): readonly Answer[] {
  return answers.map((answer) => {
    const originId = tables.interactions[answer.interactionId]?.origin?.interactionId;
    return originId === undefined ? answer : { ...answer, interactionId: originId };
  });
}

function deliveryTargetKey(
  route: Pick<Relay, "childContinuationToken" | "childSessionInbox" | "remote" | "workflowAsk">,
): string {
  if (route.workflowAsk !== undefined) return `workflow:${route.workflowAsk.control}`;
  if (route.remote !== undefined) return `remote:${route.remote.url}:${route.remote.sessionId}`;
  if (route.childSessionInbox !== undefined) return `session:${route.childSessionInbox.sessionId}`;
  return `continuation:${route.childContinuationToken}`;
}

export async function forwardRelayedDelivery(input: {
  readonly auth?: SessionAuthContext | null;
  readonly backend: RuntimeBackend;
  readonly deliveryId: string;
  readonly deliverySource?: DeliverySource;
  readonly payload: DeliverPayload;
  readonly resolveMessage: boolean;
  readonly sessionId: string;
}): Promise<
  | { readonly kind: "passthrough" }
  | {
      readonly cancelTurn: boolean;
      readonly forSelf: DeliverPayload | undefined;
      readonly kind: "handled";
    }
> {
  const { auth, backend, deliveryId, deliverySource, payload, resolveMessage, sessionId } = input;
  const record = await backend.readRecord(sessionId);
  if (record?.state === undefined) return { kind: "passthrough" };
  const requests = readHitlState(record.state).relays;
  const tables = storedProjection(record.state).view;
  const hasStale = (payload.answers ?? []).some((answer) =>
    isStaleRelayedOrBudgetAnswer(tables, answer.interactionId),
  );
  if (requests.size === 0 && !hasStale) return { kind: "passthrough" };

  const routed = routeDeliverPayload({ payload, resolveMessage, state: record.state });
  if (routed.forChildren.length === 0 && routed.refused.length === 0) {
    return { kind: "passthrough" };
  }

  const principal = principalOf(auth);
  const currentTurn = activeTurn(tables);
  const blocked = currentTurn === undefined ? undefined : waiting(tables, currentTurn.turnId);
  const askedTurn = (row: (typeof tables.interactions)[string]): string | undefined => {
    const owned = interactionOwner(tables, row).turnId;
    if (owned !== undefined && tables.turns[owned]?.status === "running") return owned;
    return blocked?.on === "interaction" &&
      blocked.interactions.some((request) => request.interactionId === row.interactionId)
      ? currentTurn?.turnId
      : undefined;
  };

  const receiptRoutes: Record<string, Relay> = {};
  const decided: { readonly answer: Answer; readonly outcome: "accepted" | "declined" }[] = [];
  const decidedHere = new Set(routed.parentActions.map((action) => action.answer.interactionId));
  const delivered = new Set<string>();
  const withdrawn = new Set<string>();
  const withdrawnTargets = new Set<string>();
  const forwardedResponses: ResponseSubmittedData[] = [];
  const withdrawTarget = (target: string): void => {
    withdrawnTargets.add(target);
    for (const [interactionId, route] of requests) {
      if (deliveryTargetKey(route) === target && !delivered.has(interactionId)) {
        withdrawn.add(interactionId);
      }
    }
  };

  let forwardedIndex = 0;
  for (const child of routed.forChildren) {
    const target = deliveryTargetKey(child);
    if (withdrawnTargets.has(target)) continue;
    for (const answer of child.payload.answers) {
      const row = tables.interactions[answer.interactionId];
      if (row === undefined) continue;
      forwardedResponses.push({
        deliveryId,
        interactionId: answer.interactionId,
        ...(answer.optionId !== undefined && { optionId: answer.optionId }),
        responseId: forwardedShareId(deliveryId, forwardedIndex++),
        ...(answer.text !== undefined && { text: answer.text }),
        ...(askedTurn(row) !== undefined && { turnId: askedTurn(row) }),
      });
    }
    try {
      if (child.workflowAsk !== undefined) {
        for (const response of child.payload.answers) {
          const answered: WorkflowToolRunAnswer =
            principal === undefined
              ? { optionId: response.optionId, status: "answered", text: response.text }
              : {
                  optionId: response.optionId,
                  responder: principal,
                  status: "answered",
                  text: response.text,
                };
          await resumeRoutedHook(child.workflowAsk.control, {
            kind: "answer",
            requestId: response.interactionId,
            response: answered,
          } satisfies WorkflowToolRunControlMessage);
          delivered.add(response.interactionId);
          decided.push({ answer: response, outcome: "accepted" });
        }
      } else if (child.remote !== undefined) {
        const remote = child.remote;
        let headers: Readonly<Record<string, string>> = {};
        if (backend.runControl !== undefined) {
          await backend.runControl(sessionId, {
            kind: "commit",
            apply: async ({ ctx, session }) => {
              headers = await resolveRemoteAgentStreamHeaders({
                dynamicBinding: remote.dynamicBinding,
                name: remote.name,
                resolverId: remote.resolverId,
                subagentRegistry: ctx.get(SessionAgentKey)?.roster({}).remote,
                url: remote.url,
              });
              return session;
            },
          });
        }
        const receipt = await respondToRemoteAgentSession({
          auth: auth ?? null,
          headers,
          idempotencyKey: `${deliveryId}:${target}`,
          remote,
          responses: remoteAnswersOf(tables, child.payload.answers),
        });
        for (const answer of child.payload.answers) {
          delivered.add(answer.interactionId);
          const route = requests.get(answer.interactionId);
          if (receipt !== undefined && route !== undefined) {
            receiptRoutes[answer.interactionId] = {
              ...route,
              receipts: { ...route.receipts, [receipt]: deliveryId },
            };
          }
        }
        if (remote.earlierProtocol === V26_INPUT_REMOTE_AGENT_PROTOCOL) {
          for (const answer of protocolTwoAnswersSettledOnForward({
            answers: child.payload.answers,
            decidedHere,
            kindOf: (interactionId) => tables.interactions[interactionId]?.request.kind,
          })) {
            decided.push({ answer, outcome: "accepted" });
          }
        }
      } else {
        const channelKind =
          deliverySource !== undefined && "channel" in deliverySource
            ? deliverySource.channel
            : "http";
        const childPayload: DeliverHookPayload = {
          auth: auth ?? null,
          deliveryMetadata: [
            {
              channelKind,
              channelName: channelKind,
              deliveryId: `${deliveryId}:relayed`,
              payloadIndex: 0,
            },
          ],
          kind: "deliver",
          payloads: [
            {
              answers: remoteAnswersOf(tables, child.payload.answers),
              ...(child.message !== undefined && { message: child.message }),
            },
          ],
        };
        await resumeRoutedSessionInbox(
          child.childSessionInbox ?? child.childContinuationToken,
          childPayload,
        );
        for (const answer of child.payload.answers) delivered.add(answer.interactionId);
      }
    } catch (error) {
      if (!isGoneError(error)) throw error;
      withdrawTarget(target);
    }
  }

  const activeParentActions = routed.parentActions.filter(
    (action) => !withdrawn.has(action.answer.interactionId),
  );
  if (backend.runControl !== undefined) {
    const refusedReason =
      routed.refused.length > 0 && routed.forChildren.length === 0
        ? staleRelayedAnswerReason(
            routed.refused.map((answer) => answer.interactionId),
            tables,
          )
        : undefined;
    await backend.runControl(sessionId, {
      kind: "commit",
      apply: async ({ publish, session, view }) => {
        const committed = await applyTransition(
          session,
          routeAnswer(view(), {
            decided: [
              ...decided,
              ...activeParentActions.map((action) => ({
                answer: action.answer,
                outcome: "declined" as const,
              })),
            ],
            deliveries:
              routed.forChildren.length > 0 || refusedReason !== undefined
                ? [
                    {
                      deliveryId,
                      ...(refusedReason === undefined &&
                        currentTurn !== undefined && {
                          consumed: { parts: [], turnId: currentTurn.turnId },
                        }),
                      ...(refusedReason !== undefined && { refused: { reason: refusedReason } }),
                      ...(principal !== undefined && { principal }),
                      ...(deliverySource !== undefined && { source: deliverySource }),
                    },
                  ]
                : [],
            forwarded: forwardedResponses,
            ...(Object.keys(receiptRoutes).length > 0 && { relays: receiptRoutes }),
            ...(withdrawn.size > 0 && { withdrawn: [...withdrawn] }),
          }),
          publish,
        );
        return committed;
      },
    });
  }

  if (activeParentActions.length > 0 && backend.runControl !== undefined) {
    await backend.runControl(sessionId, { kind: "cancel" });
  }

  return {
    cancelTurn: activeParentActions.length > 0,
    forSelf: hasDeliverableParentContent(routed.forSelf) ? routed.forSelf : undefined,
    kind: "handled",
  };
}

const CALLBACK_NOT_PENDING_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 4000];

async function isCallbackNotPending(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  const body: unknown = await response.json().catch(() => undefined);
  if (body === null || typeof body !== "object") return false;
  return (
    Reflect.get(body, "code") === REMOTE_CALLBACK_NOT_PENDING ||
    Reflect.get(body, "error") === REMOTE_CALLBACK_NOT_PENDING_MESSAGE
  );
}

export function watchTurnCaller(input: {
  readonly caller: TurnCaller;
  readonly continuationToken?: string;
  readonly eve: EveRuntime;
  readonly sessionId: string;
  readonly startIndex: number;
}): AbortController {
  const { caller, continuationToken, eve, sessionId, startIndex } = input;
  const ac = new AbortController();
  const deliverToCaller = async (body: unknown): Promise<void> => {
    if (caller.replyTo.kind === "callback") {
      for (let attempt = 0; ; attempt += 1) {
        const response = await postSessionCallbackRequest({
          body,
          url: caller.replyTo.url,
        }).catch(() => undefined);
        if (response === undefined || response.ok) return;
        if (!(await isCallbackNotPending(response))) return;
        const delay = CALLBACK_NOT_PENDING_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) return;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    await resumeRoutedHook(caller.replyTo.token, body).catch((error) => {
      if (!isGoneError(error)) return;
    });
  };
  void (async () => {
    let lastReply = "";
    let lastResult: JsonValue | undefined;
    let totalUsage:
      | {
          cacheReadTokens: number;
          cacheWriteTokens: number;
          inputTokens: number;
          outputTokens: number;
        }
      | undefined;
    const callsById = new Map<
      string,
      { readonly callId: string; readonly input?: JsonValue; readonly name: string }
    >();
    try {
      for await (const event of eve.session(sessionId).stream({
        follow: true,
        signal: ac.signal,
        startIndex,
      })) {
        if (event.type === "call.requested") {
          callsById.set(event.data.callId, {
            callId: event.data.callId,
            ...(event.data.input !== undefined && { input: event.data.input }),
            name: event.data.capability.name,
          });
        } else if (event.type === "content.completed" && event.data.kind === "result") {
          lastResult = event.data.value as JsonValue;
        } else if (
          event.type === "content.completed" &&
          event.data.kind === "text" &&
          event.data.phase === "reply" &&
          typeof event.data.value === "string"
        ) {
          lastReply = event.data.value;
        } else if (event.type === "usage.recorded") {
          const u = event.data.usage;
          totalUsage = {
            cacheReadTokens: (totalUsage?.cacheReadTokens ?? 0) + (u.cacheReadTokens ?? 0),
            cacheWriteTokens: (totalUsage?.cacheWriteTokens ?? 0) + (u.cacheWriteTokens ?? 0),
            inputTokens: (totalUsage?.inputTokens ?? 0) + (u.inputTokens ?? 0),
            outputTokens: (totalUsage?.outputTokens ?? 0) + (u.outputTokens ?? 0),
          };
        } else if (
          event.type === "interaction.opened" ||
          event.type === "interaction.settled" ||
          event.type === "response.admitted" ||
          event.type === "response.settled"
        ) {
          const data =
            event.type === "interaction.opened" && event.data.origin === undefined
              ? (() => {
                  const call =
                    "callId" in event.data.subject
                      ? callsById.get(event.data.subject.callId)
                      : undefined;
                  return {
                    ...event.data,
                    origin: {
                      ...(call !== undefined && { call }),
                      interactionId: event.data.interactionId,
                      sessionId,
                    },
                  };
                })()
              : event.data;
          const needsRoute =
            event.type === "interaction.opened" && event.data.request.kind !== "sign-in";
          const body: SubagentInteractionHookPayload = {
            callId: caller.callId,
            childSessionId: sessionId,
            events: [
              { data, type: event.type } as SubagentInteractionHookPayload["events"][number],
            ],
            kind: "subagent-interaction",
            ...(needsRoute && {
              route: {
                childContinuationToken: continuationToken ?? sessionCommandHookToken(sessionId),
                childSessionInbox: { sessionId },
                inputSource: "session",
              },
            }),
            subagentName: caller.subagentName,
          };
          await deliverToCaller(body);
        } else if (event.type === "turn.settled") {
          const failed = event.data.outcome === "failed";
          const cancelled = event.data.outcome === "cancelled";
          const usageDelta = totalUsage ?? ZERO_TOKEN_USAGE;
          const errorMessage = failed
            ? (event.data.error?.message ?? "Subagent failed.")
            : cancelled
              ? "The agent invocation was cancelled."
              : undefined;
          const settledOutput: JsonValue = lastResult !== undefined ? lastResult : lastReply;
          const result: RuntimeSubagentChildResult =
            errorMessage !== undefined
              ? {
                  callId: caller.callId,
                  isError: true,
                  kind: "subagent-result",
                  origin: "child",
                  outcome: {
                    kind: "parked",
                    result: cancelled
                      ? { kind: "cancelled" }
                      : {
                          error: { code: "SUBAGENT_EXECUTION_FAILED", message: errorMessage },
                          kind: "failed",
                        },
                    usageDelta,
                  },
                  output: { code: "SUBAGENT_EXECUTION_FAILED", message: errorMessage },
                  ...(caller.replyId !== undefined && { replyId: caller.replyId }),
                  subagentName: caller.subagentName,
                  ...(totalUsage !== undefined && { usage: totalUsage }),
                }
              : {
                  callId: caller.callId,
                  kind: "subagent-result",
                  origin: "child",
                  outcome: {
                    kind: "parked",
                    result: { kind: "succeeded", output: settledOutput },
                    usageDelta,
                  },
                  output: settledOutput,
                  ...(caller.replyId !== undefined && { replyId: caller.replyId }),
                  subagentName: caller.subagentName,
                  ...(totalUsage !== undefined && { usage: totalUsage }),
                };
          if (caller.replyTo.kind === "callback") {
            const callbackBody =
              errorMessage !== undefined
                ? {
                    callId: caller.callId,
                    error: { code: "SUBAGENT_EXECUTION_FAILED", message: errorMessage },
                    kind: "turn.failed",
                    outcome: result.outcome,
                    sessionId,
                    subagentName: caller.subagentName,
                  }
                : {
                    callId: caller.callId,
                    kind: "turn.completed",
                    outcome: result.outcome,
                    output: settledOutput,
                    sessionId,
                    subagentName: caller.subagentName,
                  };
            await deliverToCaller(callbackBody);
          } else {
            await deliverToCaller({
              kind: "runtime-action-result",
              results: [result],
            });
          }
          ac.abort();
          return;
        } else if (event.type === "session.ended") {
          ac.abort();
          return;
        }
      }
    } catch {
      return;
    }
  })();
  return ac;
}
