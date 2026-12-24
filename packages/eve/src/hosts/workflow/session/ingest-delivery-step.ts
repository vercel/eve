import { getAdapterKind } from "#channel/adapter.js";
import { buildAdapterContext } from "#channel/adapter-context.js";
import type { DeliverHookPayload, DeliverPayload } from "#channel/types.js";
import { type ContextContainer, contextStorage } from "#context/container.js";
import { ChannelInstrumentationKey } from "#context/keys.js";
import { deserializeContext } from "#execution/session/serialize-context.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import { routeProxiedDeliver } from "#hosts/workflow/runtime/proxied-deliver-step.js";
import {
  publishSessionEvents,
  type PublishedSessionEvents,
  type SessionStepInput,
  type SessionStepState,
} from "#execution/publish-session-events.js";
import { planAdmission } from "#execution/session/delivery-facts.js";
import {
  answersPromptHead,
  waitingTasks,
  type IngestDecision,
  type IngestDeliveryInput,
} from "#hosts/workflow/session/ingest-delivery-facts.js";
import type { WithSessionStateDelta } from "#execution/session/state-delta.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { cancelWorkflowWork } from "#execution/tools/workflow/cancel-work.js";
import {
  formatSupersededTasksContext,
  type WorkflowToolTaskSummary,
} from "#execution/tools/workflow/continuation-state.js";
import { admitDeliveries } from "#harness/session-machine/deliveries.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createLogger } from "#context/logging.js";
import { ChannelKey } from "#execution/session/runtime-context-keys.js";

const log = createLogger("execution.session.ingest-delivery");

interface IngestStepInput extends IngestDeliveryInput {
  readonly route?: false;
  readonly waiting?: readonly WorkflowToolTaskSummary[];
}

export async function ingestDeliveryStep(
  input: SessionStepInput & IngestStepInput,
): Promise<WithSessionStateDelta<IngestDecision & PublishedSessionEvents>> {
  "use step";
  return await withSessionStateDelta(input, ingest);
}

async function ingest(
  input: SessionStepState & IngestStepInput,
): Promise<IngestDecision & PublishedSessionEvents> {
  const routed =
    input.route === false
      ? { ...input, kind: "continue" as const, remainder: input.delivery }
      : await routeProxiedDeliver(input);
  const state = { serializedContext: routed.serializedContext, sessionState: routed.sessionState };
  if (routed.kind === "cancel-turn") return { ...state, kind: "cancel-turn" };
  const delivery = routed.remainder;
  if (delivery === undefined) return { ...state, kind: "consumed" };
  const tasks = input.waiting ?? waitingTasks(state, delivery, input.turn);
  if (tasks.length === 0) return { ...state, delivery, kind: "queue" };
  const view = storedProjection(readDurableSession(state.sessionState).state).view;
  const answersHead = answersPromptHead(view);
  const messages = delivery.payloads.filter((payload) => payload.message !== undefined);
  if (messages.every(answersHead)) return { ...state, delivery, kind: "queue" };
  const ctx = await deserializeContext(state.serializedContext);
  const accepted = await keptByChannel(ctx, delivery, messages);
  if (accepted === undefined || accepted.every(answersHead)) {
    return { ...state, delivery, kind: "queue" };
  }
  const { deliveries } = planAdmission({
    channelKind:
      ctx.get(ChannelInstrumentationKey)?.kind ?? getAdapterKind(ctx.require(ChannelKey)),
    delivery,
    payloads: accepted.map((payload) => ({ input: { message: payload.message }, payload })),
    status: (deliveryId) => view.deliveries[deliveryId]?.status,
  });
  const cancelled = await cancelWorkflowWork({
    ...input,
    ...(await publishSessionEvents({ ...input, ...state }, [admitDeliveries(deliveries)])),
    reason: "superseded-by-message",
    taskIds: tasks.map((task) => task.id),
  });
  return { ...cancelled, context: formatSupersededTasksContext(tasks), delivery, kind: "steer" };
}

async function keptByChannel(
  ctx: ContextContainer,
  delivery: DeliverHookPayload,
  messages: readonly DeliverPayload[],
): Promise<readonly DeliverPayload[] | undefined> {
  const adapter = ctx.require(ChannelKey);
  if (delivery.reply === true || adapter.deliver === undefined) return messages;
  const adapterCtx = buildAdapterContext(
    { ...adapter, state: structuredClone(adapter.state ?? {}) },
    ctx,
  );
  const kept: DeliverPayload[] = [];
  try {
    for (const payload of messages) {
      const delivered = await contextStorage.run(ctx, () =>
        adapter.deliver!(
          delivery.auth === undefined ? payload : { ...payload, auth: delivery.auth },
          adapterCtx,
        ),
      );
      if (delivered?.message !== undefined) kept.push(payload);
    }
  } catch (error) {
    log.warn("the channel deliver hook failed while checking a follow-up; the turn retries it", {
      error,
    });
    return undefined;
  }
  return kept;
}
