import { userPartsOf } from "#execution/attachments/user-parts.js";
import { selectDeliveryPayloads } from "#harness/messages.js";
import { routeAnswer } from "#harness/session-machine/transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { principalOf } from "#execution/session/delivery-facts.js";
import { activeTurn, interactionOwner, waiting } from "#protocol/session-projection/selectors.js";
import type { ResponseSubmittedData } from "#protocol/session-events/families/response.js";
import { logicalSessionToken, type SessionInboxAddress } from "#execution/session-inbox/address.js";
import { StrandedSessionOwnerError } from "#execution/session-inbox/owner.js";
import { isOwnerDeploymentDeletedError } from "#internal/workflow/owner-deployment-deleted.js";
import { hasDelegatedSessionContext } from "#execution/delegated-session-context.js";
import { buildAdapterContext } from "#channel/adapter-context.js";
import type { DeliverHookPayload, DeliverPayload } from "#channel/types.js";
import { AuthKey, TurnDeliveryIdsKey } from "#context/keys.js";
import { setChannelContext } from "#execution/channel-context.js";
import { coalesceDeliverPayloads } from "#execution/deliver-payloads.js";
import { type DurableSessionState, readDurableSession } from "#execution/durable-session-store.js";
import { isSteeringDelivery } from "#execution/session/input-queue.js";
import { continueTurnAuth, resolveTurnPrincipal } from "#execution/session/principal.js";
import {
  type PublishedSessionEvents,
  type SessionStepInput,
  type SessionStepState,
} from "#execution/publish-session-events.js";
import { type WithSessionStateDelta } from "#execution/session/state-delta.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { deserializeContext, serializeContext } from "#context/serialize.js";
import {
  ChannelKey,
  compiledBundleOf,
  SessionAgentKey,
} from "#runtime/sessions/runtime-context-keys.js";
import {
  RemoteAgentSessionGoneError,
  resolveRemoteAgentStreamHeaders,
  respondToRemoteAgentSession,
} from "#execution/agent-sessions/remote.js";
import { isRunTargetGone } from "#shared/run-errors.js";
import { routeDeliverPayload, type RoutedDeliverPayload } from "#subagents/hitl-proxy.js";
import {
  hasDeliverableParentContent,
  isStaleRelayedOrBudgetAnswer,
  staleRelayedAnswerReason,
} from "#kernel/relay.js";
import { V26_INPUT_REMOTE_AGENT_PROTOCOL } from "#protocol/remote-agent-protocol.js";
import { protocolTwoAnswersSettledOnForward } from "#subagents/protocol-two-callback.js";
import { resumeRoutedSessionInbox } from "#execution/hosts.js";
import { sendWorkflowAskAnswers } from "#execution/tools/workflow/answer.js";
import { forwardedShareId, type Relay, type WorkflowAskRoute } from "#harness/hitl/relays.js";
import { readHitlState } from "#harness/hitl/index.js";
import { commitSessionStep, publishSessionEvents } from "#execution/publish-session-events.js";
import { admitDeliveries } from "#harness/session-machine/deliveries.js";
import type { Answer } from "#shared/input.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

export type RoutedDeliverResult =
  | {
      readonly kind: "cancel-turn";
      readonly serializedContext: Record<string, unknown>;
      readonly sessionState: DurableSessionState;
    }
  | {
      readonly kind: "continue";
      readonly remainder: DeliverHookPayload | undefined;
      readonly serializedContext: Record<string, unknown>;
      readonly sessionState: DurableSessionState;
    };

interface ChildBucket {
  readonly workflowAsk?: WorkflowAskRoute;
  readonly remote?: NonNullable<import("#harness/hitl/relays.js").Relay["remote"]>;
  readonly childContinuationToken: string;
  readonly childSessionInbox?: SessionInboxAddress;
  readonly metadata: NonNullable<DeliverHookPayload["deliveryMetadata"]>[number][];
  readonly payloads: DeliverPayload[];
  readonly answeredBy: Map<string, Set<string | undefined>>;
}

export async function routeProxiedDeliverStep(
  input: SessionStepInput & { readonly delivery: DeliverHookPayload },
): Promise<WithSessionStateDelta<RoutedDeliverResult>> {
  "use step";
  return await withSessionStateDelta(input, routeProxiedDeliver);
}

async function routeProxiedDeliver(
  input: SessionStepState & { readonly delivery: DeliverHookPayload },
): Promise<RoutedDeliverResult> {
  const durableSession = readDurableSession(input.sessionState);
  const tables = storedProjection(durableSession.state).view;
  const requests = readHitlState(durableSession.state).relays;
  const { delivery: sourceDelivery, serializedContext } = await deliverChannelAnswers({
    ...input,
    routable: (response) =>
      requests.has(response.interactionId) ||
      isStaleRelayedOrBudgetAnswer(tables, response.interactionId),
  });
  const parentPayloads = new Map<number, DeliverPayload>();
  const children = new Map<string, ChildBucket>();
  const parentActions: RoutedDeliverPayload["parentActions"][number][] = [];
  const resolveMessage =
    !hasDelegatedSessionContext(serializedContext) &&
    !(sourceDelivery.deliveryMetadata ?? []).some((metadata) => metadata.hook !== undefined) &&
    isSteeringDelivery(
      sourceDelivery,
      { callerCallId: undefined, principal: resolveTurnPrincipal(undefined, serializedContext) },
      { heldOnPerson: true },
    );
  const resolvedRequests = new Set<string>();
  const answerDeliveryIds: string[] = [];
  let typedAnswer = false;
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
  const routedDeliveries: Parameters<typeof routeAnswer>[1]["deliveries"][number][] = [];
  const refusedDeliveries: {
    readonly deliveryId: string;
    readonly reason: string;
    readonly source?: { readonly channel: string };
  }[] = [];
  const answers: ResponseSubmittedData[] = [];
  const heldResponses: { readonly responseId: string; readonly reason: string }[] = [];

  for (const [sourcePayloadIndex, payload] of sourceDelivery.payloads.entries()) {
    const routed = routeDeliverPayload({
      allowRoute: (interactionId) => !resolvedRequests.has(interactionId),
      payload,
      resolveMessage,
      responder: sourceDelivery.auth ?? null,
      state: durableSession.state,
    });
    parentActions.push(...routed.parentActions);
    const payloadMetadata = (sourceDelivery.deliveryMetadata ?? []).filter(
      (metadata) => metadata.payloadIndex === sourcePayloadIndex,
    );
    const heldBy = payloadMetadata[0]?.deliveryId;
    if (heldBy !== undefined) {
      for (const [index, { answer, reason }] of routed.held.entries()) {
        const responseId = `response_${heldBy}_held_${String(index)}`;
        answers.push({
          deliveryId: heldBy,
          interactionId: answer.interactionId,
          responseId,
          value: answerValue(answer),
        });
        heldResponses.push({ reason, responseId });
      }
    }
    const refusedOnly =
      routed.forChildren.length === 0 &&
      routed.refused.length + routed.held.length > 0 &&
      !hasDeliverableParentContent(routed.forSelf);
    if (!refusedOnly && routed.forChildren.length === 0 && routed.held.length > 0) {
      for (const metadata of payloadMetadata) {
        routedDeliveries.push({
          continues: true,
          deliveryId: metadata.deliveryId,
          principal: principalOf(sourceDelivery.auth),
          source:
            metadata.channelKind === undefined ? undefined : { channel: metadata.channelKind },
        });
      }
    }
    if (refusedOnly) {
      const reason =
        routed.held[0]?.reason ??
        staleRelayedAnswerReason(
          routed.refused.map((answer) => answer.interactionId),
          tables,
        );
      for (const metadata of payloadMetadata) {
        refusedDeliveries.push({
          deliveryId: metadata.deliveryId,
          reason,
          source:
            metadata.channelKind === undefined ? undefined : { channel: metadata.channelKind },
        });
      }
    } else if (routed.forSelf !== undefined) {
      parentPayloads.set(sourcePayloadIndex, routed.forSelf);
    }
    const answeredBy = payloadMetadata[0]?.deliveryId;
    if (routed.forChildren.length > 0 && answeredBy !== undefined) {
      const message = routed.forChildren.find((forChild) => forChild.message !== undefined);
      const askedIn = routed.forChildren
        .flatMap((child) => child.payload.answers)
        .map((response) => tables.interactions[response.interactionId])
        .find((row) => {
          if (row === undefined) return false;
          return askedTurn(row) !== undefined;
        });
      const turnId = askedIn === undefined ? undefined : askedTurn(askedIn);
      if (message !== undefined && turnId !== undefined) typedAnswer = true;
      if (routed.forSelf === undefined && turnId !== undefined) {
        answerDeliveryIds.push(...payloadMetadata.map((metadata) => metadata.deliveryId));
      }
      for (const metadata of payloadMetadata) {
        routedDeliveries.push({
          consumed:
            routed.forSelf === undefined && turnId !== undefined
              ? {
                  parts: message?.message === undefined ? [] : userPartsOf(message.message),
                  turnId,
                }
              : undefined,
          continues: routed.forSelf === undefined ? undefined : true,
          deliveryId: metadata.deliveryId,
          principal: principalOf(sourceDelivery.auth),
          source:
            metadata.channelKind === undefined ? undefined : { channel: metadata.channelKind },
        });
      }
      for (const forChild of routed.forChildren) {
        for (const response of forChild.payload.answers) {
          const index = (payload.answers ?? []).indexOf(response);
          const value = answerValue(response);
          answers.push({
            deliveryId: answeredBy,
            interactionId: response.interactionId,
            responseId: `response_${answeredBy}_forwarded_${index === -1 ? `typed_0` : String(index)}`,
            value,
          });
        }
      }
    }

    for (const [childIndex, forChild] of routed.forChildren.entries()) {
      if (forChild.workflowAsk !== undefined || forChild.message !== undefined) {
        for (const { interactionId } of forChild.payload.answers)
          resolvedRequests.add(interactionId);
      }
      const key = JSON.stringify([
        forChild.childContinuationToken,
        forChild.childSessionInbox?.sessionId ?? "",
        forChild.remote?.sessionId ?? "",
        forChild.inputSource ?? null,
        forChild.workflowAsk?.control ?? null,
      ]);
      const child: ChildBucket = children.get(key) ?? {
        workflowAsk: forChild.workflowAsk,
        remote: forChild.remote,
        childContinuationToken: forChild.childContinuationToken,
        childSessionInbox: forChild.childSessionInbox,
        metadata: [],
        payloads: [],
        answeredBy: new Map(),
      };
      for (const { interactionId } of forChild.payload.answers) {
        const deliveries = child.answeredBy.get(interactionId) ?? new Set();
        child.answeredBy.set(interactionId, deliveries.add(answeredBy));
      }
      const childPayloadIndex = child.payloads.length;
      child.payloads.push(forChild.payload);
      for (const metadata of payloadMetadata) {
        child.metadata.push({
          ...metadata,
          deliveryId: forwardedShareId(metadata.deliveryId, childIndex),
          payloadIndex: childPayloadIndex,
        });
      }
      children.set(key, child);
    }
  }

  if (refusedDeliveries.length > 0) {
    const activeDeliveryIds = new Set([
      ...routedDeliveries.map((delivery) => delivery.deliveryId),
      ...(sourceDelivery.deliveryMetadata ?? [])
        .filter((metadata) => parentPayloads.has(metadata.payloadIndex))
        .map((metadata) => metadata.deliveryId),
    ]);
    for (const delivery of refusedDeliveries) {
      if (activeDeliveryIds.has(delivery.deliveryId)) continue;
      activeDeliveryIds.add(delivery.deliveryId);
      routedDeliveries.push({
        deliveryId: delivery.deliveryId,
        principal: principalOf(sourceDelivery.auth),
        refused: { reason: delivery.reason },
        source: delivery.source,
      });
    }
  }

  const published: PublishedSessionEvents = {
    serializedContext: joinAnswerToTurn(serializedContext, {
      auth: typedAnswer ? sourceDelivery.auth : undefined,
      deliveryIds: answerDeliveryIds,
    }),
    sessionState: input.sessionState,
  };
  let cancelled = false;
  const consumed = routedDeliveries.filter((delivery) => delivery.consumed !== undefined);
  const admitted =
    consumed.length === 0
      ? published
      : await commitSessionStep(
          { ...published, rerun: input.rerun, sessionWritable: input.sessionWritable },
          (view) => [routeAnswer(view, { deliveries: consumed, forwarded: [], decided: [] })],
          {
            origin: "own",
            cancelTurn: () => {
              cancelled = true;
            },
          },
        );
  if (cancelled) {
    const view = storedProjection(readDurableSession(admitted.sessionState).state).view;
    const ignored = (sourceDelivery.deliveryMetadata ?? []).filter(
      ({ deliveryId, payloadIndex }) =>
        parentPayloads.has(payloadIndex) && view.deliveries[deliveryId]?.status !== "settled",
    );
    if (ignored.length === 0) return { ...admitted, kind: "cancel-turn" };
    const settled = await publishSessionEvents(
      { ...admitted, rerun: input.rerun, sessionWritable: input.sessionWritable },
      [
        admitDeliveries(
          ignored.map(({ channelKind, deliveryId }) => ({
            deliveryId,
            ignored: {},
            principal: principalOf(sourceDelivery.auth),
            recorded: view.deliveries[deliveryId] !== undefined,
            source: channelKind === undefined ? undefined : { channel: channelKind },
          })),
        ),
      ],
    );
    return {
      kind: "cancel-turn",
      serializedContext: settled.serializedContext,
      sessionState: settled.sessionState,
    };
  }

  const receiptRoutes: Record<string, Relay> = {};
  const decided: { answer: Answer; outcome: "accepted" | "declined" }[] = [];
  const decidedHere = new Set(parentActions.map((action) => action.answer.interactionId));
  const delivered = new Set<string>();
  const withdrawn = new Set<string>();
  const withdrawnTargets = new Set<string>();
  const withdrawTarget = (target: string): void => {
    withdrawnTargets.add(target);
    for (const [interactionId, route] of requests) {
      if (deliveryTargetKey(route) === target && !delivered.has(interactionId)) {
        withdrawn.add(interactionId);
      }
    }
  };
  for (const [childKey, child] of children) {
    const target = deliveryTargetKey(child);
    if (withdrawnTargets.has(target)) continue;
    try {
      if (child.workflowAsk !== undefined) {
        const responses = coalesceDeliverPayloads(child.payloads).answers ?? [];
        for (const response of responses) {
          await sendWorkflowAskAnswers(
            child.workflowAsk,
            [response],
            principalOf(sourceDelivery.auth),
          );
          delivered.add(response.interactionId);
          decided.push({ answer: response, outcome: "accepted" });
        }
      } else if (child.remote !== undefined) {
        const { remote } = child;
        const ctx = await deserializeContext(serializedContext);
        const bundle = compiledBundleOf(ctx);
        const headers = await resolveRemoteAgentStreamHeaders({
          bundle,
          subagentRegistry:
            bundle === undefined ? ctx.get(SessionAgentKey)?.roster({}).remote : undefined,
          name: remote.name,
          dynamicBinding: remote.dynamicBinding,
          resolverId: remote.resolverId,
          url: remote.url,
        });
        const responses = coalesceDeliverPayloads(child.payloads).answers ?? [];
        const receipt = await respondToRemoteAgentSession({
          remote,
          headers,
          auth: sourceDelivery.auth,
          idempotencyKey: await answersIdempotencyKey(sourceDelivery, childKey),
          responses: remoteAnswers(tables, responses),
        });
        for (const [interactionId, deliveryIds] of child.answeredBy) {
          delivered.add(interactionId);
          const route = requests.get(interactionId);
          const [deliveryId, ...others] = deliveryIds;
          if (receipt === undefined || route === undefined) continue;
          if (deliveryId === undefined || others.length > 0) continue;
          receiptRoutes[interactionId] = {
            ...route,
            receipts: { ...route.receipts, [receipt]: deliveryId },
          };
        }
        if (remote.earlierProtocol === V26_INPUT_REMOTE_AGENT_PROTOCOL) {
          for (const answer of protocolTwoAnswersSettledOnForward({
            answers: responses,
            decidedHere,
            kindOf: (interactionId) => tables.interactions[interactionId]?.request.kind,
          }))
            decided.push({ answer, outcome: "accepted" });
        }
      } else {
        await resumeRoutedSessionInbox(child.childSessionInbox ?? child.childContinuationToken, {
          ...sourceDelivery,
          deliveryMetadata: child.metadata.length === 0 ? undefined : child.metadata,
          payloads: child.payloads,
        });
        for (const interactionId of child.answeredBy.keys()) delivered.add(interactionId);
      }
    } catch (error) {
      if (!isChildTargetGone(error)) throw error;
      withdrawTarget(target);
    }
  }

  const activeParentActions = parentActions.filter(
    (action) => !withdrawn.has(action.answer.interactionId),
  );
  const context = await commitSessionStep(
    { ...admitted, rerun: input.rerun, sessionWritable: input.sessionWritable },
    (view) => [
      routeAnswer(view, {
        decided: [
          ...decided,
          ...activeParentActions.map((action) => ({
            answer: action.answer,
            outcome: "declined" as const,
          })),
        ],
        deliveries: routedDeliveries,
        forwarded: answers,
        refused: heldResponses,
        relays: Object.keys(receiptRoutes).length === 0 ? undefined : receiptRoutes,
        withdrawn: withdrawn.size === 0 ? undefined : [...withdrawn],
      }),
    ],
    { origin: "relayed" },
  );
  if (activeParentActions[0] !== undefined)
    return { ...context, kind: activeParentActions[0].kind };
  const orderedParentPayloads = [...parentPayloads].sort(([a], [b]) => a - b);
  const remainder =
    orderedParentPayloads.length === 0
      ? undefined
      : selectDeliveryPayloads(
          sourceDelivery,
          orderedParentPayloads.map(([index, payload]) => ({ index, payload })),
        );
  return { ...context, kind: "continue", remainder };
}

function answerValue(answer: Answer): { optionId?: string; text?: string } {
  const value: { optionId?: string; text?: string } = {};
  if (answer.optionId !== undefined) value.optionId = answer.optionId;
  if (answer.text !== undefined) value.text = answer.text;
  return value;
}

function isChildTargetGone(error: unknown): boolean {
  return (
    isRunTargetGone(error) ||
    error instanceof StrandedSessionOwnerError ||
    isOwnerDeploymentDeletedError(error) ||
    error instanceof RemoteAgentSessionGoneError
  );
}

function deliveryTargetKey(
  route: Pick<Relay, "childContinuationToken" | "childSessionInbox" | "remote" | "workflowAsk">,
): string {
  if (route.workflowAsk !== undefined) return `workflow:${route.workflowAsk.control}`;
  if (route.remote !== undefined)
    return JSON.stringify(["remote", route.remote.url, route.remote.sessionId]);
  return `local:${logicalSessionToken(route.childSessionInbox ?? route.childContinuationToken)}`;
}

export function remoteAnswers(tables: SessionView, responses: readonly Answer[]): Answer[] {
  return responses.map((answer) => ({
    ...answer,
    interactionId:
      tables.interactions[answer.interactionId]?.origin?.interactionId ?? answer.interactionId,
  }));
}

export async function answersIdempotencyKey(
  delivery: DeliverHookPayload,
  childKey: string,
): Promise<string | undefined> {
  const deliveryIds = (delivery.deliveryMetadata ?? []).map((metadata) => metadata.deliveryId);
  if (deliveryIds.length === 0) return undefined;
  const named = JSON.stringify([deliveryIds, childKey]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(named));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"));
  return `eve-answers:${hex.join("")}`;
}

function joinAnswerToTurn(
  serializedContext: Record<string, unknown>,
  answer: { readonly auth: DeliverHookPayload["auth"]; readonly deliveryIds: readonly string[] },
): Record<string, unknown> {
  const joined = { ...serializedContext };
  if (answer.auth !== undefined) {
    joined[AuthKey.name] = continueTurnAuth(
      serializedContext[AuthKey.name] as DeliverHookPayload["auth"],
      answer.auth,
    );
  }
  if (answer.deliveryIds.length > 0) {
    const current = (joined[TurnDeliveryIdsKey.name] as readonly string[] | undefined) ?? [];
    joined[TurnDeliveryIdsKey.name] = [...new Set([...current, ...answer.deliveryIds])];
  }
  return joined;
}

export async function mapHeldAnswersStep(
  input: SessionStepInput & {
    readonly delivery: DeliverHookPayload;
    readonly requestIds: readonly string[];
  },
): Promise<WithSessionStateDelta<{ readonly delivery: DeliverHookPayload | undefined }>> {
  "use step";
  return await withSessionStateDelta(input, async (step) => {
    const requestIds = new Set(step.requestIds);
    const mapped = await deliverChannelAnswers({
      ...step,
      routable: (response) => requestIds.has(response.interactionId),
    });
    return mapped.delivery === step.delivery
      ? { delivery: undefined }
      : { delivery: mapped.delivery, serializedContext: mapped.serializedContext };
  });
}

async function deliverChannelAnswers(
  input: SessionStepState & {
    readonly delivery: DeliverHookPayload;
    readonly routable: (response: Answer) => boolean;
  },
): Promise<{
  readonly delivery: DeliverHookPayload;
  readonly serializedContext: Record<string, unknown>;
}> {
  const { routable } = input;
  const unrouted = input.delivery.payloads.some(
    (payload) => payload.answers?.some((response) => !routable(response)) === true,
  );
  if (!unrouted) return input;
  const ctx = await deserializeContext(input.serializedContext);
  const adapter = ctx.require(ChannelKey);
  if (adapter.deliver === undefined) return input;

  let state = adapter.state ?? {};
  let mapped = false;
  const payloads: DeliverPayload[] = [];
  for (const payload of input.delivery.payloads) {
    if (payload.answers === undefined) {
      payloads.push(payload);
      continue;
    }
    const responses: Answer[] = [];
    for (const response of payload.answers) {
      if (routable(response)) {
        responses.push(response);
        continue;
      }
      const adapterCtx = buildAdapterContext({ ...adapter, state: structuredClone(state) }, ctx);
      const result = await adapter.deliver(
        {
          ...payload,
          ...(input.delivery.auth !== undefined && { auth: input.delivery.auth }),
          answers: [response],
          message: undefined,
        },
        adapterCtx,
      );
      const routed = result?.answers?.filter(routable) ?? [];
      if (routed.length === 0) {
        responses.push(response);
        continue;
      }
      mapped = true;
      state = adapterCtx.state;
      responses.push(...routed);
    }
    payloads.push({ ...payload, answers: responses });
  }
  if (!mapped) return input;

  const session = await deserializeContext(input.serializedContext);
  setChannelContext(session, { ...adapter, state });
  return {
    delivery: { ...input.delivery, payloads },
    serializedContext: serializeContext(session),
  };
}
