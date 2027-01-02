import { waitFactsOf } from "#execution/core/step-session.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession, HarnessStepInput, StepResult } from "#harness/types.js";
import { sessionWait } from "#kernel/wait.js";
import type { SessionProjection } from "#protocol/session-projection.js";
import { openSignIns } from "#protocol/session-projection/reader.js";

export const MAX_MODEL_CALL_BATCH_DURATION_MS = 75_000;

interface SliceResult extends StepResult {
  readonly stepsRun: number;
}

export function canContinueModelCallBatch(input: {
  readonly lastCall: boolean;
  readonly steeringSignal?: AbortSignal;
  readonly result: StepResult;
  readonly projection: SessionProjection;
}): boolean {
  if (
    input.lastCall ||
    input.steeringSignal?.aborted === true ||
    input.result.outcome.kind !== "continue" ||
    input.result.outcome.checkpoint === true
  ) {
    return false;
  }

  const { state } = input.result.session;
  const view = sessionView(input.projection, state);
  if ((view.turn.continuations ?? []).length > 0) return false;
  const facts = waitFactsOf(view, state);
  const hasOtherPersonWait =
    facts.hasOtherPersonWait || openSignIns(input.projection.view).length > 0;
  return (
    sessionWait({ ...facts, hasQueuedTurnInput: false, hasOtherPersonWait }, 0, []).kind !==
    "waiting"
  );
}

export async function runSlice(input: {
  readonly steeringSignal?: AbortSignal;
  readonly initialInput: HarnessStepInput | undefined;
  readonly initialSession: HarnessSession;
  readonly maxSteps: number;
  readonly maxDurationMs?: number;
  readonly now?: () => number;
  readonly runStep: (input: {
    readonly firstCall: boolean;
    readonly lastCall: boolean;
    readonly session: HarnessSession;
    readonly stepInput: HarnessStepInput | undefined;
  }) => Promise<StepResult>;
}): Promise<SliceResult> {
  let session = input.initialSession;
  let stepInput = input.initialInput;
  let stepsRun = 0;
  const now = input.now ?? Date.now;
  const startedAt = now();

  while (true) {
    const lastCall = stepsRun + 1 >= input.maxSteps;
    const result = await input.runStep({
      firstCall: stepsRun === 0,
      lastCall,
      session,
      stepInput,
    });
    stepsRun++;
    if (
      (input.maxDurationMs !== undefined && now() - startedAt >= input.maxDurationMs) ||
      !canContinueModelCallBatch({
        lastCall,
        steeringSignal: input.steeringSignal,
        result,
        projection: storedProjection(result.session.state),
      })
    ) {
      return { ...result, stepsRun };
    }
    session = result.session;
    stepInput = undefined;
  }
}
