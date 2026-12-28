import { createHook, getWorkflowMetadata, type Hook } from "@workflow/core";
import {
  SESSION_INBOX_SESSION_ID_METADATA_KEY,
  sessionInboxHookToken,
} from "#shared/session-inbox-address.js";
import type { SessionInboxPayload, SessionInboxTransport } from "#execution/session-inbox/inbox.js";
import { claimHookOwnership, disposeHook } from "#hosts/workflow/runtime/hook-ownership.js";
import type { WorkflowToolRunMessageBatch } from "#execution/tools/workflow/messages.js";

export type SessionHook = Hook<SessionInboxPayload | WorkflowToolRunMessageBatch>;

export function workflowInboxTransport(sessionId: string): SessionInboxTransport<SessionHook> {
  return {
    open: (token, { claimedAtStart, force }) =>
      createHook<SessionInboxPayload | WorkflowToolRunMessageBatch>(
        claimedAtStart
          ? { token: sessionInboxHookToken(token) }
          : ({
              token: sessionInboxHookToken(token),
              metadata: { [SESSION_INBOX_SESSION_ID_METADATA_KEY]: sessionId },
              ...(force === true && { experimental_force: true }),
            } as Parameters<typeof createHook>[0]),
      ),
    confirm: (hook) => claimHookOwnership(hook),
    dispose: (hook) => disposeHook(hook),
    ownerRunId: () => getWorkflowMetadata().workflowRunId,
  };
}
