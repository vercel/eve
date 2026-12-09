import { randomBytes } from "node:crypto";

import type { ModelMessage, ToolCallPart } from "ai";

import { TOOL_EXECUTION_DENIED_MESSAGE } from "#harness/approval-outcome.js";
import { toJsonValue } from "#harness/call-facts.js";
import {
  interruptedCallResult,
  MAX_NOTED_CALLS,
  truncateNotedInput,
  type InterruptedCall,
} from "#harness/interrupted-attempt.js";
import type { ToolResultPart } from "#harness/session-machine/suspended-steps.js";
import {
  batchContinuations,
  type Batch,
  type SessionView,
  type StepCoordinates,
} from "#harness/session-machine/view.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import type { JsonValue } from "#shared/json.js";

export const CODE_MODE_CONTINUATION_KIND = "code-mode";

type TurnWithBatches = Pick<SessionView["turn"], "batches">;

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
  readonly excludedTools?: readonly string[];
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
  event: StepCoordinates,
  maxSubagents: number,
  excludedTools?: readonly string[],
): ProgramRun {
  const js = (input as { readonly js?: unknown } | null)?.js;
  return {
    agentCalls: 0,
    callId,
    code: typeof js === "string" ? js : "",
    counts: {},
    event,
    ...(excludedTools !== undefined && excludedTools.length > 0 && { excludedTools }),
    maxSubagents,
    pending: [],
    resolutions: [],
    security: {
      maxAgeMs: CONTINUATION_MAX_AGE_MS,
      signingKey: randomBytes(32).toString("base64url"),
    },
    toolName,
    unfinished: [],
  };
}

export function programsOf(turn: TurnWithBatches): readonly ProgramRun[] {
  return batchContinuations(turn.batches).flatMap((continuation) =>
    continuation.kind === CODE_MODE_CONTINUATION_KIND ? [continuation.state as ProgramRun] : [],
  );
}

export function programOf(turn: TurnWithBatches, callId: string): ProgramRun | undefined {
  return programsOf(turn).find((program) => program.callId === callId);
}

export function programBatch(
  turn: TurnWithBatches,
  program: Pick<ProgramRun, "callId">,
): Batch | undefined {
  return turn.batches.find((batch) => batch.owner === program.callId);
}

export function runnableProgram(
  turn: TurnWithBatches,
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

export function interruptedProgramCall(
  call: InterruptedCall | undefined,
  options?: { readonly approved?: boolean },
): ProgramCallResult {
  switch (call?.outcome) {
    case "completed":
      return call.output === undefined
        ? {
            error: interruptedCallResult(call),
            outcome: "abandoned",
            status: "failed",
          }
        : { output: call.output, status: "completed" };
    case "failed":
      return { error: call.error ?? interruptedCallResult(call), status: "failed" };
    case "rejected":
      return {
        error: call.error ?? interruptedCallResult(call),
        outcome: "rejected",
        status: "failed",
      };
    default:
      return {
        error: interruptedCallResult(call, options),
        outcome: "abandoned",
        status: "failed",
      };
  }
}

export function resumeProgramBatch(
  program: ProgramRun,
  batch: Batch,
  stoppedResultOf: (callId: string) => ProgramCallResult = notRun,
): ProgramRun {
  let resumed: ProgramRun = { ...program, pending: [] };
  const resolutions = [...program.resolutions];
  for (const [callId, work] of Object.entries(batch.work)) {
    const result =
      work.phase.kind === "settled" ? programResultOf(work.phase.result) : stoppedResultOf(callId);
    resumed = withSettledCall(resumed, work.call, result);
    const pending = program.pending.find((entry) => entry.callId === callId);
    if (pending !== undefined) {
      resolutions.push({ interruptionId: pending.interruptionId, result });
    }
  }
  return { ...resumed, resolutions };
}

export function recoverProgramCalls(
  program: ProgramRun,
  calls: ReadonlyMap<string, InterruptedCall>,
): ProgramRun {
  const matched = [...calls].filter(([callId]) => isProgramCall(program.callId, callId));
  if (matched.length === 0) return program;
  return {
    ...program,
    recovered: {
      ...program.recovered,
      ...Object.fromEntries(
        matched.map(([callId, { error, name, outcome, output, started }]) => [
          callId,
          {
            name,
            started,
            ...(error !== undefined && { error }),
            ...(outcome !== undefined && { outcome }),
            ...(output !== undefined && { output }),
          },
        ]),
      ),
    },
  };
}

function notRun(): ProgramCallResult {
  return { error: "This call did not run.", outcome: "interrupted", status: "failed" };
}
