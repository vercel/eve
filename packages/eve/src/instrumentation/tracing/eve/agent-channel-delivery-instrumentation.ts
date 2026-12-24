import type { InstrumentationProviderDefinition } from "#instrumentation/lifecycle.js";
import { contentAttribute } from "@vercel/agent-runs/otel";
import {
  bindTraceStateStore,
  type AgentTraceStateStore,
} from "#instrumentation/tracing/eve/agent-trace-state.js";
import { isSampledTrace } from "#shared/trace-policy.js";
import { enteredView } from "#harness/session-machine/current.js";

export function createAgentChannelDeliveryInstrumentation(input: {
  readonly recordInputs: boolean;
  readonly stateStore: AgentTraceStateStore;
}): Pick<NonNullable<InstrumentationProviderDefinition["events"]>, "delivery.consumed"> {
  return {
    async "delivery.consumed"(event, handlerCtx) {
      if (event.turnId === undefined) return;
      const ctx = handlerCtx.snapshot?.stateContext ?? handlerCtx.snapshot?.context;
      if (ctx !== undefined && enteredView(ctx)?.deliveries[event.deliveryId]?.parts?.length === 0)
        return;
      const store = bindTraceStateStore(input.stateStore, ctx);
      await store.update("turn", JSON.stringify([event.sessionId, event.turnId]), (turn) => {
        if (!isSampledTrace(turn.context) || turn.consumedDeliveryId === null) return turn;
        if (turn.consumedDeliveryId !== undefined && turn.consumedDeliveryId !== event.deliveryId) {
          return { ...turn, channelDelivery: undefined, consumedDeliveryId: null };
        }
        return {
          ...turn,
          consumedDeliveryId: event.deliveryId,
          channelDelivery:
            event.delivery === undefined
              ? undefined
              : {
                  ...event.delivery,
                  inputAttribute: input.recordInputs ? contentAttribute(event.input) : undefined,
                },
        };
      });
    },
  };
}
