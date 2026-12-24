import type { JsonObject } from "#shared/json.js";
import {
  classifyModelCallError,
  describeModelCallError,
  extractModelCallErrorDetails,
  refusesOnlyTheCaller,
} from "#execution/model-port/call/errors.js";
import type { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import type { CompactionOverflowError } from "#shared/compaction.js";
import { createErrorId, createLogger, formatError } from "#context/logging.js";
import { toErrorMessage } from "#shared/errors.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import type { StepResult } from "#harness/types.js";
import type { ModelErrorsPort } from "#context/core-host.js";
import type { ErrorInfo, Usage } from "#protocol/session-events/envelope.js";
import { fail } from "#harness/session-machine/transitions.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  createFrameworkUserMessage,
  type HarnessModelMessage,
  turnAnchorOf,
} from "#harness/messages.js";

const log = /*#__PURE__*/ createLogger("harness.tool-loop");

export function thrownErrorClassName(error: unknown): string | undefined {
  return error instanceof Error && error.name.length > 0 && error.name !== "Error"
    ? error.name
    : undefined;
}

export function modelCallErrorInfo(error: unknown, modelErrors?: ModelErrorsPort): ErrorInfo {
  return { code: "MODEL_CALL_FAILED", message: describeModelCallError(error, modelErrors).message };
}

export async function reportModelCallFailure(
  runtime: Pick<StepRuntime, "emit" | "hasDelegatedCaller" | "hostPorts" | "instrumentation">,
  store: SessionStore,
  error: unknown,
  options: { readonly perUserModel: boolean; readonly usage?: Usage },
): Promise<StepResult> {
  const { usage } = options;
  runtime.instrumentation?.recordError(error);
  if (runtime.emit === undefined) throw error;
  const { sessionId } = store.session();
  const { turnId } = store.position();
  const errorId = createErrorId();
  const coordinates = { errorId, sessionId, turnId };
  const modelErrors = runtime.hostPorts.provider.modelErrors;
  const streamWriteDetails = modelErrors?.extractWorkflowStreamWriteDetails?.(error) ?? null;
  if (streamWriteDetails !== null) {
    log.error("workflow stream write failed — parking session for retry by the user", {
      ...streamWriteDetails,
      ...coordinates,
      error,
    });
    await store.apply(
      fail(store.view(), {
        code: "WORKFLOW_STREAM_WRITE_FAILED",
        details: { ...streamWriteDetails, errorId },
        message: toErrorMessage(error),
        usage,
      }),
    );
    return { outcome: { kind: "idle" }, session: store.session() };
  }

  const { message, refused, rejection, summary } = describeModelCallError(error, modelErrors);
  const output = summary?.hint === undefined ? message : `${message} ${summary.hint}`;
  const diagnostics = extractModelCallErrorDetails(error, modelErrors);
  const details: JsonObject =
    summary !== null
      ? {
          errorId,
          message: summary.message,
          name: summary.name,
          semanticErrorId: summary.id,
          ...diagnostics,
          ...(summary.hint !== undefined && { hint: summary.hint }),
        }
      : rejection !== null
        ? { errorId, message: toErrorMessage(error), name: rejection.name, ...diagnostics }
        : { ...formatError(error, errorId), ...diagnostics };
  const terminal = endsSession(error, options.perUserModel, modelErrors);
  if (terminal && summary !== null) {
    log.error(`${summary.name}: ${summary.message}`, { ...coordinates, hint: summary.hint });
  } else {
    log.error(
      rejection?.message ??
        (terminal
          ? "model call failed terminally"
          : "model call failed — parking session for retry by the user"),
      summary !== null || rejection !== null
        ? { ...coordinates, details: diagnostics }
        : { ...coordinates, error },
    );
  }
  const errorName = thrownErrorClassName(error);
  await store.apply(
    fail(store.view(), {
      code: "MODEL_CALL_FAILED",
      details,
      message,
      ...(errorName !== undefined && { name: errorName }),
      ...(terminal && { terminal: true }),
      usage,
    }),
  );
  if (terminal)
    return {
      outcome: runtime.hasDelegatedCaller
        ? { kind: "ended", isError: true, output }
        : { kind: "ended", output: "" },
      session: store.session(),
    };
  if (refused && turnId !== undefined) {
    const rewrite = withoutTurnInput(store.session().history, turnId);
    if (rewrite !== undefined) store.setSession(changeHistory(store.session(), { rewrite }));
  }
  store.setSession({ ...store.session(), outputSchema: undefined });
  return {
    outcome: { kind: "settled", turn: { isError: true, output } },
    session: store.session(),
  };
}

function endsSession(
  error: unknown,
  perUserModel: boolean,
  modelErrors?: ModelErrorsPort,
): boolean {
  if (refusesOnlyTheCaller(error, perUserModel)) return false;
  return classifyModelCallError(error, modelErrors) === "terminal";
}

const REFUSED_TURN_NOTE = createFrameworkUserMessage(
  "context.instruction",
  "The model provider refused a response in this turn, so the turn ended with an error and the request that started it was removed from this conversation. Any tool calls that follow ran before the refusal.",
);

function withoutTurnInput(
  history: readonly HarnessModelMessage[],
  turnId: string,
): HarnessModelMessage[] | undefined {
  let noted = false;
  const rewrite = history.flatMap((message, index) => {
    if (turnAnchorOf(message) !== turnId) return [message];
    if (noted) return [];
    noted = true;
    return history[index - 1]?.content === REFUSED_TURN_NOTE.content ? [] : [REFUSED_TURN_NOTE];
  });
  return noted ? rewrite : undefined;
}

export async function reportCompactionFailure(
  store: SessionStore,
  error: CompactionOverLimitError | CompactionOverflowError,
): Promise<StepResult> {
  const { sessionId } = store.session();
  log.error(error.message, { sessionId, turnId: store.position().turnId });
  await store.apply(fail(store.view(), { code: "COMPACTION_FAILED", message: error.message }));
  store.setSession({ ...store.session(), outputSchema: undefined });
  return {
    outcome: { kind: "settled", turn: { isError: true, output: error.message } },
    session: store.session(),
  };
}
