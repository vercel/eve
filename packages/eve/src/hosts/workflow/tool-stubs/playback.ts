import { StubPlayback } from "#tool-stubs/playback.js";
import {
  publishStubFailureStep,
  startStubPlaybackStep,
  stopStubPlaybackStep,
} from "#hosts/workflow/tool-stubs/steps.js";
import type { StubScope } from "#tool-stubs/types.js";

export type { StubRequest } from "#hosts/workflow/tool-stubs/workflow.js";

export async function withStubPlayback<T>(
  scope: StubScope | undefined,
  sessionId: string,
  run: () => Promise<T>,
): Promise<T> {
  if (scope === undefined || scope.rootSessionId !== undefined) return await run();
  try {
    new StubPlayback(scope.rules);
  } catch (error) {
    await publishStubFailureStep({
      sessionId,
      error: error instanceof Error ? error.message : "Could not create tool stub validators.",
    });
    throw error;
  }
  const playback = await startStubPlaybackStep({
    rules: scope.rules,
    sessionId,
    token: scope.token,
  });
  try {
    return await run();
  } finally {
    await stopStubPlaybackStep({ runId: playback.runId });
  }
}
