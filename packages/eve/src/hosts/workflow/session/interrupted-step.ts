import {
  MAX_TURN_INTERRUPTIONS,
  turnInterruptions,
  withTurnInterruptions,
} from "#kernel/session-state.js";
import type { RuntimeIdentity } from "#protocol/session-events/families/session.js";
import type { ContextContainer } from "#context/container.js";
import { serializeContext } from "#execution/session/serialize-context.js";
import {
  hasMessageFileParts,
  preserveStoppedTurnMessage,
  withAttachmentStagingScope,
} from "#execution/cancelled-model-call-batch.js";
import { preserveCancelledTurnMessage } from "#execution/cancelled-turn-message.js";
import { hasUserFileParts, stageHistoryAttachments } from "#execution/attachments/staging.js";
import type { OrphanedLine } from "#execution/publish-session-events.js";
import { reconcileSessionContinuationToken } from "#execution/reconcile-session-continuation-token.js";
import { resolveSessionStepResult } from "#execution/session/turn-step-result.js";
import type { DurableStepResult } from "#execution/session/turn-step-types.js";
import { formatSupersededTasksContext } from "#execution/tools/workflow/continuation-state.js";
import { LEGACY_CODE_MODE_CONTINUATION_KIND } from "#backcompat/legacy-code-mode/driver.js";
import { reconcileInterruptedTasks } from "#backcompat/superseded-tasks/reconcile-interrupted-tasks.js";
import { interruptedAttemptNote, type InterruptedCall } from "#harness/interrupted-attempt.js";
import { createImportedHistoryMessages } from "#harness/messages.js";
import {
  compactInput,
  isEmptyInput,
  typedResponseId,
  withoutHistory,
} from "#harness/hitl/index.js";
import type { SessionView as PublicSessionView } from "#protocol/session-projection/tables.js";
import { supersede } from "#harness/session-machine/cascade.js";
import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import { durableContinuationsOf, isDurableChildCall } from "#execution/code-mode/batch.js";
import { batchApprovalAsks, batchContinuations } from "#harness/session-machine/view.js";
import { rowOf, type Ref } from "#protocol/session-projection/tree.js";
import {
  applyTransition,
  commitTransitions,
  dropClosedRecords,
  saveTransition,
  sessionView,
} from "#harness/session-machine/commit.js";
import { currentProjection, saveSessionProjection } from "#harness/session-machine/current.js";
import {
  clearedByAttempt,
  stopInterruptedSteps,
} from "#harness/session-machine/host-transitions.js";
import { fail, receive } from "#harness/session-machine/transitions.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { failInterruptedControl } from "#harness/session-machine/deliveries.js";
import type {
  Commit,
  ControlDelivery,
  HarnessSession,
  HarnessStepInput,
  SessionPublication,
  StepResult,
} from "#harness/types.js";
import { createErrorId, createLogger } from "#context/logging.js";
import { eventsOfLine } from "#protocol/session-lines.js";
import type { SessionOutcome } from "#protocol/session-events/families/session.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";

const log = createLogger("execution.interrupted-step");

export interface InterruptedAttempt {
  readonly since: number;
  readonly calls: ReadonlyMap<string, InterruptedCall>;
  readonly settledInteractions: ReadonlySet<string>;
  readonly sessionEnded: SessionOutcome | undefined;
  readonly cleared: boolean;
  readonly settledTurn?: { readonly failed: boolean; readonly text?: string };
}

export function readInterruptedAttempt(
  since: number,
  lines: readonly OrphanedLine[],
): InterruptedAttempt {
  const calls = new Map<string, { -readonly [K in keyof InterruptedCall]: InterruptedCall[K] }>();
  const replies = new Map<string, string>();
  const settledInteractions = new Set<string>();
  let sessionEnded: SessionOutcome | undefined;
  let cleared = false;
  let settledTurn: InterruptedAttempt["settledTurn"];
  const call = (callId: string) => {
    let found = calls.get(callId);
    if (found === undefined) calls.set(callId, (found = { name: "", started: false }));
    return found;
  };
  for (const { line, position } of lines) {
    if (!("facts" in line)) continue;
    for (const event of eventsOfLine(line, position, line.at)) {
      switch (event.type) {
        case "call.requested":
          Object.assign(call(event.data.callId), {
            input: event.data.input,
            name: event.data.capability.name,
          });
          break;
        case "call.started":
          call(event.data.callId).started = true;
          break;
        case "call.settled":
          Object.assign(call(event.data.callId), {
            error: event.data.error?.message,
            outcome: event.data.outcome,
            output: event.data.output,
          });
          break;
        case "interaction.settled":
          settledInteractions.add(event.data.interactionId);
          break;
        case "content.completed":
          if (event.data.kind === "text" && typeof event.data.value === "string") {
            replies.set(event.data.partId, event.data.value);
          }
          break;
        case "turn.settled": {
          const text = (event.data.reply ?? []).flatMap((partId) => replies.get(partId) ?? []);
          settledTurn = {
            failed: event.data.outcome === "failed",
            ...(text.length > 0 && { text: text.join("\n\n") }),
          };
          break;
        }
        case "session.ended":
          sessionEnded = event.data.outcome;
          break;
        case "context.settled":
          if (event.data.kind === "clear" && event.data.outcome === "completed") cleared = true;
          break;
      }
    }
  }
  return { calls, cleared, sessionEnded, settledInteractions, settledTurn, since };
}

export async function recoverInterruptedStep(input: {
  readonly attempt: InterruptedAttempt;
  readonly ctx: ContextContainer;
  readonly publish: (
    publication: SessionPublication,
    session: HarnessSession,
  ) => Promise<HarnessSession>;
  readonly session: HarnessSession;
  readonly stepInput: HarnessStepInput | undefined;
  readonly admission: Commit;
  readonly control?: {
    readonly kind: "clear" | "compact";
    readonly delivery?: ControlDelivery;
  };
  readonly failed?: { readonly error: { readonly name?: string }; readonly stopped?: true };
  readonly runtime?: RuntimeIdentity;
}): Promise<
  | { readonly result: DurableStepResult }
  | { readonly session: HarnessSession; readonly stepInput: HarnessStepInput | undefined }
> {
  const { attempt, ctx } = input;
  const reconciled = await reconcileInterruptedTasks({
    projection: currentProjection(ctx),
    session: input.session,
    since: attempt.since,
  });
  let session = reconciled.session;
  const publish = async (publication: SessionPublication) => {
    session = await input.publish(publication, session);
  };
  const view = () => sessionView(currentProjection(ctx), session.state);
  const closeAttempt = async (which: (ref: Ref, row: OpenRow) => boolean) => {
    const tables = currentProjection(ctx).view;
    const closures = supersede(
      tables,
      (ref) => {
        const row = rowOf(tables, ref.family, ref.id) as OpenRow | undefined;
        return row !== undefined && which(ref, row);
      },
      "step-interrupted",
    );
    if (closures.length > 0) await publish(closures);
  };
  const introduced = (row: OpenRow) => row.introducedAt >= attempt.since;
  const finish = (result: StepResult) => {
    const saved = saveSessionProjection(
      dropClosedRecords(
        reconcileSessionContinuationToken(ctx, result.session),
        currentProjection(ctx),
      ),
      ctx,
    );
    return {
      result: resolveSessionStepResult({ ...result, session: saved }, serializeContext(ctx)),
    };
  };

  if (attempt.sessionEnded !== undefined) {
    return finish({
      outcome: {
        kind: "ended",
        isError: attempt.sessionEnded === "failed",
        output: attempt.settledTurn?.text ?? "",
      },
      session,
    });
  }
  if (input.control !== undefined) {
    await closeAttempt(
      ({ family }, row) => (family === "run" || family === "change") && introduced(row),
    );
    if (attempt.cleared) {
      session = saveTransition(session, clearedByAttempt(view()));
    }
    const { delivery, kind } = input.control;
    const status =
      delivery === undefined
        ? undefined
        : currentProjection(ctx).view.deliveries[delivery.deliveryId]?.status;
    if (delivery !== undefined && status !== "settled") {
      await publish(failInterruptedControl(delivery, kind, { recorded: status !== undefined }));
    }
    return finish({ outcome: { kind: "idle" }, session });
  }

  const { settledTurn } = attempt;
  if (settledTurn !== undefined && activeTurnIdOf(currentProjection(ctx)) === undefined) {
    const rawImported = createImportedHistoryMessages(
      input.stepInput?.history ?? [],
      session.history,
    );
    const hasFiles =
      rawImported.some(hasUserFileParts) || hasMessageFileParts(input.stepInput?.message);
    session = await withAttachmentStagingScope(ctx, session, hasFiles, async (current) => {
      const imported = await stageHistoryAttachments(rawImported, ctx);
      const withImported =
        imported.length > 0 ? changeHistory(current, { append: imported }) : current;
      return await preserveCancelledTurnMessage(withImported, input.stepInput, ctx);
    });
    if (settledTurn.text !== undefined) {
      session = changeHistory(session, {
        append: [{ content: settledTurn.text, role: "assistant" }],
      });
    }
    return finish({
      outcome: {
        kind: "settled",
        turn: { isError: settledTurn.failed, output: settledTurn.text ?? "" },
      },
      session,
    });
  }

  const currentView = view();
  const stop = stopInterruptedSteps(currentView, attempt, defaultContinuationDrivers());
  const durablePrograms = durableContinuationsOf(stop.turn).map(({ callId }) => callId);
  const legacyPrograms = batchContinuations(stop.turn.batches)
    .filter((entry) => entry.kind === LEGACY_CODE_MODE_CONTINUATION_KIND)
    .map(({ callId }) => callId);
  const programs = [...durablePrograms, ...legacyPrograms];
  const liveDrivers = new Set(batchContinuations(stop.turn.batches).map(({ callId }) => callId));
  const programCall = (callId: string) =>
    durablePrograms.some((program) => isDurableChildCall(program, callId)) ||
    legacyPrograms.some((program) => callId.startsWith(`${program}/`));
  const asked = new Set(
    stop.stopped.flatMap((batch) =>
      batchApprovalAsks(batch).map((request) => request.interactionId),
    ),
  );
  const stoppedCalls = new Set([
    ...stop.stopped.flatMap((batch) => Object.keys(batch.work)),
    ...stop.turn.batches.flatMap((batch) =>
      Object.entries(batch.work).flatMap(([callId, work]) =>
        work.phase.kind === "settled" ? [callId] : [],
      ),
    ),
  ]);
  await closeAttempt(({ family, id }, row) => {
    switch (family) {
      case "run":
      case "change":
        return introduced(row);
      case "call":
        if (row.taskId !== undefined || programs.includes(id) || liveDrivers.has(id)) return false;
        return (
          attempt.calls.get(id)?.started === true ||
          stoppedCalls.has(id) ||
          (introduced(row) && !programCall(id))
        );
      case "interaction":
        return !view().relayedRequestIds.has(id) && (introduced(row) || asked.has(id));
      default:
        return false;
    }
  });

  const tables = currentProjection(ctx).view;
  const coalescedDeliveryId =
    input.stepInput?.message === undefined
      ? input.stepInput?.deliveries?.at(-1)?.deliveryId
      : undefined;
  const queued = withoutSettledInput(tables, attempt.settledInteractions, stop.turn.queued, {
    coalescedDeliveryId,
    since: attempt.since,
  });
  const stepInput = withoutSettledInput(tables, attempt.settledInteractions, input.stepInput, {
    since: attempt.since,
  });
  const transition =
    queued === stop.turn.queued
      ? stop
      : {
          ...stop,
          turn: {
            ...stop.turn,
            queued: queued === undefined || isEmptyInput(queued) ? undefined : compactInput(queued),
          },
        };
  const turnId = activeTurnIdOf(currentProjection(ctx));
  const interruptions = turnId === undefined ? 0 : turnInterruptions(session.state, turnId) + 1;
  session = saveTransition(session, transition);
  const note = interruptedAttemptNote(
    new Map(
      [...attempt.calls].filter(([callId]) => !programs.includes(callId) && !programCall(callId)),
    ),
  );
  if (note !== undefined) session = changeHistory(session, { append: [note] });
  const stopped = input.failed?.stopped === true;
  if (stopped || (input.failed === undefined && interruptions <= MAX_TURN_INTERRUPTIONS)) {
    const recoveredInput =
      !stopped && reconciled.superseded.length > 0 && stepInput?.message !== undefined
        ? {
            ...stepInput,
            context: [
              ...(stepInput.context ?? []),
              formatSupersededTasksContext(reconciled.superseded),
            ],
          }
        : stepInput;
    return {
      session:
        turnId === undefined ? session : withTurnInterruptions(session, turnId, interruptions),
      stepInput: recoveredInput,
    };
  }

  if (input.admission.length > 0) await publish(input.admission);
  const deliveries = (stepInput?.deliveries ?? []).filter(
    ({ deliveryId }) => currentProjection(ctx).view.deliveries[deliveryId]?.status === "admitted",
  );
  if (deliveries.length > 0) {
    await publish(
      commitTransitions([
        receive(view(), {
          deliveries,
          ...(input.runtime !== undefined && { runtime: input.runtime }),
        }),
      ]),
    );
  }
  const failing = activeTurnIdOf(currentProjection(ctx));
  if (failing === undefined) return finish({ outcome: { kind: "idle" }, session });
  session = await preserveStoppedTurnMessage(ctx, session, stepInput);
  const failure =
    input.failed === undefined
      ? {
          code: "STEP_INTERRUPTED",
          details: { errorId: createErrorId() },
          message: "This turn was interrupted too many times to continue.",
        }
      : {
          code: "TURN_FAILED",
          details: { errorId: createErrorId() },
          message: "This turn failed before it finished. Send another message to continue.",
        };
  log.error("turn failed", {
    code: failure.code,
    errorName: input.failed?.error.name,
    errorId: failure.details.errorId,
    sessionId: session.sessionId,
    turnId: failing,
  });
  session = await applyTransition(session, fail(view(), failure), publish);
  return finish({
    outcome: { kind: "settled", turn: { isError: true, output: failure.message } },
    session,
  });
}

interface OpenRow {
  readonly introducedAt: number;
  readonly taskId?: string;
}

export function withoutSettledInput(
  view: PublicSessionView,
  settledInteractions: ReadonlySet<string>,
  stepInput: HarnessStepInput | undefined,
  options?: { readonly coalescedDeliveryId?: string; readonly since?: number },
): HarnessStepInput | undefined {
  if (stepInput === undefined) return undefined;
  const answers = stepInput.answers?.filter(
    (answer) => !settledInteractions.has(answer.interactionId),
  );
  const since = options?.since ?? 0;
  const settledTyped = (deliveryId: string, approvalOnly: boolean) => {
    const response = view.responses[typedResponseId(deliveryId, 0)];
    return (
      response !== undefined &&
      response.introducedAt >= since &&
      settledInteractions.has(response.interactionId) &&
      (!approvalOnly || view.interactions[response.interactionId]?.request.kind === "approval")
    );
  };
  const typedSettled =
    stepInput.deliveries?.some((delivery) => settledTyped(delivery.deliveryId, false)) === true ||
    (options?.coalescedDeliveryId !== undefined && settledTyped(options.coalescedDeliveryId, true));
  if (!typedSettled) {
    return answers?.length === stepInput.answers?.length ? stepInput : { ...stepInput, answers };
  }
  return {
    ...stepInput,
    answers,
    context: undefined,
    deliveries: withoutHistory(stepInput.deliveries),
    history: undefined,
    message: undefined,
  };
}
