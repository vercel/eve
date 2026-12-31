import { transition, type Transition } from "#harness/session-machine/commit.js";
import {
  coalesceTurnInputs,
  frameworkMessageKindForStepInput,
  markFrameworkStepInput,
} from "#harness/messages.js";
import { type HarnessStepInput } from "#harness/types.js";
import { type TurnState, type SessionView } from "#harness/session-machine/view.js";
import { preserveClientContext } from "#shared/client-context.js";

function preserveFrameworkKind<T extends object>(target: T, source: object | undefined): T {
  const kind = frameworkMessageKindForStepInput(source);
  return kind === undefined ? target : markFrameworkStepInput(target, kind);
}

export type ResolvedStepInput = HarnessStepInput & { readonly messageConsumed?: boolean };

export function isEmptyInput(input: HarnessStepInput): boolean {
  return Object.keys(compactInput(input)).length === 0;
}

export function turnInputOnly(input: ResolvedStepInput | undefined): HarnessStepInput | undefined {
  if (input === undefined) return undefined;
  const result: {
    auth?: HarnessStepInput["auth"];
    context?: HarnessStepInput["context"];
    history?: HarnessStepInput["history"];
    message?: HarnessStepInput["message"];
    metadata?: HarnessStepInput["metadata"];
    uploadPolicy?: HarnessStepInput["uploadPolicy"];
    urlGrants?: HarnessStepInput["urlGrants"];
  } = {};
  if ((input.context?.length ?? 0) > 0) result.context = input.context;
  if ((input.history?.length ?? 0) > 0) result.history = input.history;
  if (input.message !== undefined && input.messageConsumed !== true) result.message = input.message;
  if (input.metadata !== undefined && input.messageConsumed !== true)
    result.metadata = input.metadata;
  if (
    input.message !== undefined &&
    input.messageConsumed !== true &&
    (input.urlGrants?.length ?? 0) > 0
  ) {
    result.urlGrants = input.urlGrants;
  }
  const turnInput: {
    auth?: HarnessStepInput["auth"];
    uploadPolicy?: HarnessStepInput["uploadPolicy"];
  } & HarnessStepInput = preserveFrameworkKind(
    preserveClientContext(result, input),
    result.message !== undefined ? input : undefined,
  );
  if (isEmptyInput(turnInput)) return undefined;
  if (input.auth !== undefined) turnInput.auth = input.auth;
  if (input.uploadPolicy !== undefined) turnInput.uploadPolicy = input.uploadPolicy;
  return turnInput;
}

export function withoutTurnInput(input: ResolvedStepInput | undefined): ResolvedStepInput {
  const result: {
    answers?: HarnessStepInput["answers"];
    outputSchema?: HarnessStepInput["outputSchema"];
    deliveries?: HarnessStepInput["deliveries"];
  } = {};
  if ((input?.answers?.length ?? 0) > 0) result.answers = input!.answers;
  if ((input?.deliveries?.length ?? 0) > 0) result.deliveries = input!.deliveries;
  if (input?.outputSchema !== undefined) result.outputSchema = input.outputSchema;
  return result;
}

export function compactInput(input: ResolvedStepInput | undefined): ResolvedStepInput {
  if (input === undefined) return {};
  const result: {
    auth?: HarnessStepInput["auth"];
    context?: HarnessStepInput["context"];
    history?: HarnessStepInput["history"];
    answers?: HarnessStepInput["answers"];
    message?: HarnessStepInput["message"];
    messageConsumed?: boolean;
    metadata?: HarnessStepInput["metadata"];
    outputSchema?: HarnessStepInput["outputSchema"];
    deliveries?: HarnessStepInput["deliveries"];
    uploadPolicy?: HarnessStepInput["uploadPolicy"];
    urlGrants?: HarnessStepInput["urlGrants"];
  } = {};
  if ((input.deliveries?.length ?? 0) > 0) result.deliveries = input.deliveries;
  if ((input.context?.length ?? 0) > 0) result.context = input.context;
  if ((input.history?.length ?? 0) > 0) result.history = input.history;
  if ((input.answers?.length ?? 0) > 0) result.answers = input.answers;
  if (input.message !== undefined) result.message = input.message;
  if (input.messageConsumed === true) result.messageConsumed = true;
  if (input.metadata !== undefined) result.metadata = input.metadata;
  if (input.outputSchema !== undefined) result.outputSchema = input.outputSchema;
  if (input.uploadPolicy !== undefined) result.uploadPolicy = input.uploadPolicy;
  if (input.message !== undefined && (input.urlGrants?.length ?? 0) > 0) {
    result.urlGrants = input.urlGrants;
  }
  if (input.auth !== undefined && Object.keys(result).length > 0) result.auth = input.auth;
  return preserveFrameworkKind(
    preserveClientContext(result, input),
    result.message !== undefined ? input : undefined,
  );
}

export function clearQueuedInput(view: SessionView): Transition {
  return transition({ events: [], turn: { ...view.turn, queued: undefined } });
}

export function queueInput(view: SessionView, input: HarnessStepInput | undefined): Transition {
  return transition({ events: [], turn: withQueued(view.turn, input) });
}

export function withQueued(turn: TurnState, queued: HarnessStepInput | undefined): TurnState {
  if (queued === undefined || isEmptyInput(queued)) return turn;
  return {
    ...turn,
    queued: turn.queued === undefined ? queued : coalesceTurnInputs(turn.queued, queued),
  };
}
