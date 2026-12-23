import { coalesceTurnInputs } from "#harness/messages.js";
import {
  awaitedRequestIds,
  resolveTextInput,
  resolveTypedApproval,
  type ResolvedStepInput,
} from "#harness/hitl/delivery.js";
import {
  convertStaleResponsesToUserMessage,
  dropStaleSessionLimitContinuationResponses,
} from "#harness/hitl/stale-responses.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { HarnessStepInput } from "#harness/types.js";
import type { MessageContent } from "#shared/message-content.js";

export interface HumanIntakeInput {
  readonly input: HarnessStepInput | undefined;
  readonly queued: HarnessStepInput | undefined;
  readonly hasOpenLimit: boolean;
  readonly typedAnswersAllowed: boolean;
  readonly view: SessionView;
}

export interface HumanIntakeResult {
  readonly displayMessage?: MessageContent;
  readonly ignoredDeliveryIds?: readonly string[];
  readonly input?: ResolvedStepInput;
  readonly rawInput?: HarnessStepInput;
  readonly typedMessage?: HarnessStepInput["message"];
}

export function resolveHumanIntake(ctx: HumanIntakeInput): HumanIntakeResult {
  const tables = ctx.view.projection.view;
  const incoming =
    ctx.typedAnswersAllowed && ctx.queued !== undefined && ctx.hasOpenLimit
      ? resolveTextInput(tables, ctx.input)
      : ctx.input;
  const merged =
    ctx.queued === undefined
      ? incoming
      : incoming === undefined
        ? ctx.queued
        : coalesceTurnInputs(ctx.queued, incoming);
  const pendingRequestIds = awaitedRequestIds(ctx.view);
  const converted = convertStaleResponsesToUserMessage({
    awaitingPerson: pendingRequestIds.size > 0 || ctx.view.signIns.length > 0,
    pendingRequestIds,
    stepInput: dropStaleSessionLimitContinuationResponses({
      pendingRequestIds,
      stepInput: merged,
    }),
    view: tables,
  });
  const baseInput = converted.stepInput;
  const normalized: HumanIntakeResult =
    converted.kind === "converted"
      ? {
          displayMessage: converted.displayMessage,
          input: baseInput,
          rawInput: baseInput,
        }
      : {
          ...(converted.ignoredDeliveryIds !== undefined && {
            ignoredDeliveryIds: converted.ignoredDeliveryIds,
          }),
          input: baseInput,
          rawInput: baseInput,
        };
  if (!ctx.typedAnswersAllowed) return normalized;
  const typed = resolveTypedApproval(ctx.view, normalized.input);
  const answered = ctx.hasOpenLimit ? resolveTextInput(tables, typed) : typed;
  const preservedContext =
    answered?.messageConsumed === true &&
    (ctx.queued?.context?.length ?? 0) > 0 &&
    (answered.context?.length ?? 0) === 0
      ? { ...answered, context: ctx.queued!.context }
      : answered;
  return {
    ...normalized,
    input: preservedContext,
    rawInput: normalized.rawInput ?? normalized.input,
    typedMessage: typed?.message,
  };
}
