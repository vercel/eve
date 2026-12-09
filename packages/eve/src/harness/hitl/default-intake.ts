import {
  awaitedRequestIds,
  resolveTextInput,
  resolveTypedApproval,
} from "#harness/hitl/delivery.js";
import {
  convertStaleResponsesToUserMessage,
  dropStaleSessionLimitContinuationResponses,
} from "#harness/hitl/stale-responses.js";
import { defineInternalHarness, type Harness } from "#shared/harness-definition.js";

export function textAnswersPolicy(): Harness {
  return defineInternalHarness({
    name: "eve/text-answers",
    async intake(ctx, below) {
      if (!ctx.typedAnswersAllowed) return await below();
      const tables = ctx.view.projection.view;
      const incoming =
        ctx.queued !== undefined && ctx.hasOpenLimit
          ? resolveTextInput(tables, ctx.input)
          : ctx.input;
      const result = await below(incoming === ctx.input ? undefined : { input: incoming });
      const typed = resolveTypedApproval(ctx.view, result.input);
      const answered = ctx.hasOpenLimit ? resolveTextInput(tables, typed) : typed;
      return {
        ...result,
        input: answered,
        rawInput: result.rawInput ?? result.input,
        typedMessage: typed?.message,
      };
    },
  });
}

export function staleAnswersPolicy(): Harness {
  return defineInternalHarness({
    name: "eve/stale-answers",
    async intake(ctx, below) {
      const result = await below();
      const tables = ctx.view.projection.view;
      const pendingRequestIds = awaitedRequestIds(ctx.view);
      const converted = convertStaleResponsesToUserMessage({
        awaitingPerson: pendingRequestIds.size > 0 || ctx.view.signIns.length > 0,
        pendingRequestIds,
        stepInput: dropStaleSessionLimitContinuationResponses({
          pendingRequestIds,
          stepInput: result.input,
        }),
        view: tables,
      });
      return converted.kind === "converted"
        ? {
            ...result,
            displayMessage: converted.displayMessage,
            input: converted.stepInput,
            rawInput: converted.stepInput,
          }
        : {
            ...result,
            ...(converted.ignoredDeliveryIds !== undefined && {
              ignoredDeliveryIds: converted.ignoredDeliveryIds,
            }),
            input: converted.stepInput,
            rawInput: converted.stepInput,
          };
    },
  });
}
