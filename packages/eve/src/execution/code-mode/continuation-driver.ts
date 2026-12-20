import type { HarnessStack } from "#definitions/harness/stack.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { isProgramTool } from "#execution/tasks/tool-entry-point.js";
import { runProgramStep, stopProgram } from "#execution/code-mode/program-step.js";
import {
  CODE_MODE_CONTINUATION_KIND,
  interruptedProgramCall,
  isProgramCall,
  newProgram,
  programAsContinuation,
  programOf,
  recoverProgramCalls,
  resumeProgramBatch,
  runnableProgram,
  type ProgramRun,
} from "#execution/code-mode/programs.js";
import { DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS } from "#execution/dynamic-workflow/schema.js";
import type { SessionStore } from "#execution/core/step-session.js";

function requireCodeModeProgram(store: SessionStore, callId: string): ProgramRun {
  const program = programOf(store.view().turn, callId);
  if (program === undefined) {
    throw new Error(`Missing code-mode continuation for ${callId}.`);
  }
  return program;
}

export const codeModeContinuationDriver: ContinuationDriver = {
  kind: CODE_MODE_CONTINUATION_KIND,
  start({ callId, definition, event, excludedTools, input, toolName }) {
    if (!isProgramTool(definition)) return undefined;
    const exclude = definition?.workflowProgram?.exclude;
    return programAsContinuation(
      newProgram(
        callId,
        toolName,
        input,
        event,
        definition?.workflowProgram?.maxSubagents ?? DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS,
        exclude === undefined
          ? excludedTools
          : [...new Set([...(excludedTools ?? []), ...exclude])],
      ),
    );
  },
  inspect(_runtime, store, activeTurnId) {
    const program = runnableProgram(store.view().turn, activeTurnId);
    if (program === undefined) return [];
    return [
      {
        callId: program.callId,
        kind: CODE_MODE_CONTINUATION_KIND,
        onSteer: "cancel",
        version: 1,
      },
    ];
  },
  resume(runtime, store, callId) {
    return runProgramStep(runtime, store, requireCodeModeProgram(store, callId));
  },
  async cancel(runtime, store, callId) {
    await stopProgram(runtime, store, requireCodeModeProgram(store, callId));
  },
  resumeBatch(continuation, batch, stoppedCallOf) {
    const program = continuation.state as ProgramRun;
    const resumed = resumeProgramBatch(
      program,
      batch,
      stoppedCallOf === undefined
        ? undefined
        : (callId) => {
            const stopped = stoppedCallOf(callId);
            return stopped.call !== undefined || stopped.approved !== undefined
              ? interruptedProgramCall(stopped.call, { approved: stopped.approved })
              : {
                  error: stopped.message ?? "This call did not run.",
                  outcome: "interrupted",
                  status: "failed",
                };
          },
    );
    return programAsContinuation(resumed);
  },
  recoverInterrupted(continuation, calls, options) {
    const program = continuation.state as ProgramRun;
    if (options?.fullProjection === true) {
      const matched = [...calls].filter(([callId]) => isProgramCall(program.callId, callId));
      if (matched.length === 0) return continuation;
      const hasRunning = matched.some(([, call]) => call.started && call.outcome === undefined);
      const committedCount = Object.values(program.counts).reduce((sum, count) => sum + count, 0);
      if (!hasRunning && matched.length <= committedCount) return continuation;
      const unchanged = matched.every(([callId, call]) => {
        const existing = program.recovered?.[callId];
        return (
          existing !== undefined &&
          existing.started === call.started &&
          existing.outcome === call.outcome
        );
      });
      if (unchanged) return continuation;
    }
    const recovered = recoverProgramCalls(program, calls);
    return recovered === program ? continuation : programAsContinuation(recovered);
  },
};

export function withStackCodeModeContinuation(
  continuations: readonly ContinuationDriver[] | undefined,
  _harness: HarnessStack,
): readonly ContinuationDriver[] | undefined {
  if (continuations?.some((driver) => driver.kind === CODE_MODE_CONTINUATION_KIND) === true) {
    return continuations;
  }
  return [...(continuations ?? []), codeModeContinuationDriver];
}
