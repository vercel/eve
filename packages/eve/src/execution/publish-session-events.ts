import { hasSessionLineStore, installedDurableHost } from "#execution/hosts.js";
import { isOwnerDeploymentDeletedError } from "#execution/session-events/owner-deployment-deleted.js";
import {
  publishTerminalSessionEventWithHost,
  type TerminalSessionEventInput,
} from "#execution/session-events/terminal-events.js";
import { workflowStorage } from "#hosts/runtime/workflow-host.js";

export { commitSessionStep } from "#execution/session-events/commit-session-step.js";
export {
  foldOrphanedLines,
  followInterruptedAttempt,
  readOrphanedLines,
  type OrphanedLine,
} from "#execution/session-events/orphaned-lines.js";
export {
  openSessionEventPublisher,
  type SessionEventDispatcher,
  type SessionEventPublisher,
  type SessionEventWriter,
} from "#execution/session-events/session-publisher.js";
export {
  enterSessionStep,
  publishFromSessionStep,
  publishSessionEvents,
  readSessionProjection,
  restoreSessionStep,
  type Entered,
  type PublishedSessionEvents,
  type RestoredSessionHistoryStep,
  type RestoredSessionStep,
  type SessionHistoryStepInput,
  type SessionHistoryStepState,
  type SessionStepInput,
  type SessionStepPublication,
  type SessionStepState,
  type SessionUpdate,
} from "#execution/session-events/session-step.js";
export type {
  SessionEnding,
  TerminalSessionEventInput,
} from "#execution/session-events/terminal-events.js";
export type { SessionEventOrigin } from "#execution/session-events/session-publisher.js";

export async function publishTerminalSessionEvent(input: TerminalSessionEventInput): Promise<void> {
  return await publishTerminalSessionEventWithHost(input, {
    assertSessionAnchorKeyAvailable,
    isOwnerDeploymentDeletedError,
  });
}

async function assertSessionAnchorKeyAvailable(sessionId: string): Promise<void> {
  if (
    sessionId.length === 0 ||
    hasSessionLineStore(sessionId) ||
    installedDurableHost()?.name !== "workflow"
  ) {
    return;
  }
  await workflowStorage.assertSessionAnchorKeyAvailable(sessionId);
}
