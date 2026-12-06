import { toBase64Url } from "#shared/bytes.js";

import type { ModelMessage, ToolCallPart } from "ai";

import { TOOL_EXECUTION_DENIED_MESSAGE } from "#harness/approval-outcome.js";
import { toJsonValue } from "#harness/call-facts.js";
import { MAX_NOTED_CALLS, truncateNotedInput } from "#harness/interrupted-attempt.js";
import type { ToolResultPart } from "#harness/session-machine/suspended-steps.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import type { JsonValue } from "#shared/json.js";

export const CODE_MODE_CONTINUATION_KIND = "code-mode";

type TurnWithContinuations = SessionView["turn"];
type SuspendedTurnStep = TurnWithContinuations["suspended"][number];
type StepCoords = SuspendedTurnStep["event"];

export type ProgramCallResult =
  | { readonly status: "completed"; readonly output: JsonValue }
  | {
      readonly status: "failed";
      readonly error: string;
      readonly outcome?: "rejected" | "interrupted" | "abandoned";
    };

export type ProgramUnfinishedCall = {
  readonly tool: string;
  readonly outcome: string;
  readonly input: string;
};

export type RecoveredProgramCall = {
  readonly name: string;
  readonly started: boolean;
  readonly outcome?: string;
  readonly output?: JsonValue;
  readonly error?: string;
};

export type ProgramRun = {
  readonly callId: string;
  readonly toolName: string;
  readonly code: string;
  readonly maxSubagents: number;
  readonly event: {
    readonly sequence: number;
    readonly stepIndex: number;
    readonly turnId: string;
  };
  readonly security: { readonly maxAgeMs?: number; readonly signingKey: string };
  readonly continuation?: string;
  readonly pending: readonly { readonly interruptionId: string; readonly callId: string }[];
  readonly resolutions: readonly {
    readonly interruptionId: string;
    readonly result: ProgramCallResult;
  }[];
  readonly counts: Readonly<Record<string, number>>;
  readonly agentCalls: number;
  readonly unfinished: readonly ProgramUnfinishedCall[];
  readonly recovered?: Readonly<Record<string, RecoveredProgramCall>>;
};

export function programAsContinuation(program: ProgramRun): ToolContinuation {
  return {
    callId: program.callId,
    kind: CODE_MODE_CONTINUATION_KIND,
    onSteer: "cancel",
    state: program as JsonValue,
    version: 1,
  };
}

export function programCallId(programId: string, index: number): string {
  return `${programId}/${String(index)}`;
}

export function isProgramCall(programId: string, callId: string): boolean {
  return callId.startsWith(`${programId}/`);
}

const CONTINUATION_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

export function newProgram(
  callId: string,
  toolName: string,
  input: unknown,
  event: StepCoords,
  maxSubagents: number,
): ProgramRun {
  const js = (input as { readonly js?: unknown } | null)?.js;
  return {
    agentCalls: 0,
    callId,
    code: typeof js === "string" ? js : "",
    counts: {},
    event,
    maxSubagents,
    pending: [],
    resolutions: [],
    security: {
      maxAgeMs: CONTINUATION_MAX_AGE_MS,
      signingKey: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
    },
    toolName,
    unfinished: [],
  };
}

export function programsOf(
  turn: Pick<TurnWithContinuations, "continuations">,
): readonly ProgramRun[] {
  return (turn.continuations ?? []).flatMap((continuation) =>
    continuation.kind === CODE_MODE_CONTINUATION_KIND ? [continuation.state as ProgramRun] : [],
  );
}

export function programOf(
  turn: Pick<TurnWithContinuations, "continuations">,
  callId: string,
): ProgramRun | undefined {
  return programsOf(turn).find((program) => program.callId === callId);
}

export function withProgram(
  turn: TurnWithContinuations,
  program: ProgramRun,
): TurnWithContinuations {
  const others = (turn.continuations ?? []).filter(({ callId }) => callId !== program.callId);
  return { ...turn, continuations: [...others, programAsContinuation(program)] };
}

export function withoutPrograms(
  turn: TurnWithContinuations,
  callIds: ReadonlySet<string>,
): TurnWithContinuations {
  const continuations = turn.continuations ?? [];
  if (callIds.size === 0 || continuations.every(({ callId }) => !callIds.has(callId))) return turn;
  const kept = continuations.filter(({ callId }) => !callIds.has(callId));
  const { continuations: _continuations, ...rest } = turn;
  return {
    ...rest,
    ...(kept.length > 0 && { continuations: kept }),
    suspended: turn.suspended.filter(
      (step) => step.program === undefined || !callIds.has(step.program.callId),
    ),
  };
}

export function programBatch(
  turn: Pick<TurnWithContinuations, "suspended">,
  program: Pick<ProgramRun, "callId">,
): SuspendedTurnStep | undefined {
  return turn.suspended.find((step) => step.program?.callId === program.callId);
}

export function runnableProgram(
  turn: Pick<TurnWithContinuations, "continuations" | "suspended">,
  turnId: string | undefined,
): ProgramRun | undefined {
  if (turnId === undefined) return undefined;
  return programsOf(turn).find(
    (program) => program.event.turnId === turnId && programBatch(turn, program) === undefined,
  );
}

export function batchCall(callId: string, toolName: string, input: unknown): ToolCallPart {
  return { input, toolCallId: callId, toolName, type: "tool-call" };
}

export function batchMessages(calls: readonly ToolCallPart[]): ModelMessage[] {
  return [{ content: [...calls], role: "assistant" }];
}

export function programResultOf(output: ToolResultPart["output"]): ProgramCallResult {
  switch (output.type) {
    case "text":
      return { output: output.value, status: "completed" };
    case "json":
      return { output: output.value as JsonValue, status: "completed" };
    case "error-text":
      return { error: output.value, status: "failed" };
    case "error-json":
      return { error: errorText(output.value), status: "failed" };
    case "execution-denied":
      return {
        error: output.reason ?? TOOL_EXECUTION_DENIED_MESSAGE,
        outcome: "rejected",
        status: "failed",
      };
    default:
      return { output: toJsonValue(output.value), status: "completed" };
  }
}

function errorText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null && "message" in value) {
    const { message } = value as { readonly message: unknown };
    if (typeof message === "string") return message;
  }
  return JSON.stringify(value);
}

export function withSettledCall(
  program: ProgramRun,
  call: { readonly toolName: string; readonly input: unknown },
  result: ProgramCallResult,
): ProgramRun {
  const outcome = result.status === "completed" ? "completed" : (result.outcome ?? "failed");
  const counts = { ...program.counts, [outcome]: (program.counts[outcome] ?? 0) + 1 };
  if (outcome === "completed" || program.unfinished.length >= MAX_NOTED_CALLS)
    return { ...program, counts };
  const unfinished: ProgramUnfinishedCall = {
    input: truncateNotedInput(JSON.stringify(call.input ?? {})),
    outcome,
    tool: call.toolName,
  };
  return { ...program, counts, unfinished: [...program.unfinished, unfinished] };
}

export function resumePrograms(
  turn: TurnWithContinuations,
  batches: readonly SuspendedTurnStep[],
  stoppedResultOf: (callId: string) => ProgramCallResult = notRun,
): TurnWithContinuations {
  let next = turn;
  for (const batch of batches) {
    const program = batch.program === undefined ? undefined : programOf(next, batch.program.callId);
    if (program === undefined) continue;
    const results = new Map<string, ProgramCallResult>();
    for (const message of batch.messages) {
      if (message.role !== "tool") continue;
      for (const part of message.content) {
        if (part.type === "tool-result") results.set(part.toolCallId, programResultOf(part.output));
      }
    }
    let resumed: ProgramRun = { ...program, pending: [] };
    const resolutions = [...program.resolutions];
    for (const call of batchCalls(batch)) {
      const result = results.get(call.toolCallId) ?? stoppedResultOf(call.toolCallId);
      resumed = withSettledCall(resumed, call, result);
      const pending = program.pending.find(({ callId }) => callId === call.toolCallId);
      if (pending !== undefined)
        resolutions.push({ interruptionId: pending.interruptionId, result });
    }
    next = withProgram(next, { ...resumed, resolutions });
  }
  return next;
}

function batchCalls(batch: SuspendedTurnStep): ToolCallPart[] {
  return batch.messages.flatMap((message) =>
    message.role !== "assistant" || typeof message.content === "string"
      ? []
      : message.content.filter((part): part is ToolCallPart => part.type === "tool-call"),
  );
}

function notRun(): ProgramCallResult {
  return { error: "This call did not run.", outcome: "interrupted", status: "failed" };
}
