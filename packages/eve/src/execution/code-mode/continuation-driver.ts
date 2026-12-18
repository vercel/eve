import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { isProgramTool } from "#execution/tasks/tool-entry-point.js";
import { runProgramStep, stopProgram } from "#execution/code-mode/program-step.js";
import {
  CODE_MODE_CONTINUATION_KIND,
  interruptedProgramCall,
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
  recoverInterrupted(continuation, calls) {
    const program = continuation.state as ProgramRun;
    const recovered = recoverProgramCalls(program, calls);
    return recovered === program ? continuation : programAsContinuation(recovered);
  },
};
