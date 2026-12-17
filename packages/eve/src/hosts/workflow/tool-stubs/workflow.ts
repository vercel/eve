import { createHook } from "#compiled/@workflow/core/index.js";
import { claimHookOwnership, disposeHook } from "#hosts/workflow/runtime/hook-ownership.js";
import { StubPlayback } from "#tool-stubs/playback.js";
import {
  failStubSessionStep,
  publishStubFailureStep,
  publishStubResultStep,
} from "#hosts/workflow/tool-stubs/steps.js";
import type { StubCall, ToolStub } from "#tool-stubs/types.js";

export type StubRequest =
  | { readonly kind: "call"; readonly call: StubCall }
  | { readonly kind: "failure"; readonly callId: string; readonly error: string };

export interface ToolStubPlaybackWorkflowInput {
  readonly rules: readonly ToolStub[];
  readonly sessionId: string;
  readonly token: string;
}

export async function toolStubPlaybackWorkflow(
  input: ToolStubPlaybackWorkflowInput,
): Promise<void> {
  "use workflow";

  let playback: StubPlayback;
  try {
    playback = new StubPlayback(input.rules);
  } catch (error) {
    await publishStubFailureStep({
      sessionId: input.sessionId,
      error: error instanceof Error ? error.message : "Could not create tool stub validators.",
    });
    throw error;
  }

  const hook = createHook<StubRequest>({ token: input.token });
  let failed = false;
  let rejectPending!: (error: unknown) => void;
  const pendingFailure = new Promise<never>((_, reject) => {
    rejectPending = reject;
  });

  const serve = async (): Promise<never> => {
    for await (const request of hook) {
      const matchedBefore = playback.matchedRuleCount;
      const result =
        request.kind === "failure"
          ? playback.fail(request.callId, request.error)
          : playback.call(request.call);
      if (result.kind === "error" && !failed) {
        await publishStubFailureStep({ sessionId: input.sessionId, error: result.error });
        failed = true;
      }
      void publishStubResultStep({
        sessionId: input.sessionId,
        callId: request.kind === "call" ? request.call.callId : `${request.callId}:failure`,
        result,
        matchedRuleId:
          result.kind === "stub" && playback.matchedRuleCount > matchedBefore
            ? result.ruleId
            : undefined,
      }).catch(rejectPending);
    }
    throw new Error("Tool stub playback ended before its session.");
  };

  try {
    await claimHookOwnership(hook);
    await Promise.race([serve(), pendingFailure]);
  } catch {
    await publishStubFailureStep({
      sessionId: input.sessionId,
      error: "Tool stub playback failed.",
    });
    await failStubSessionStep(input.sessionId);
  } finally {
    await disposeHook(hook);
  }
}
