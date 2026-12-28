import { workflowInboxTransport } from "#hosts/workflow/session-inbox/workflow-transport.js";
import { createHook, getWorkflowMetadata } from "@workflow/core";

import { createSessionInbox } from "#execution/session-inbox/inbox.js";
import { sessionCommandHookToken } from "#shared/session-inbox-address.js";

export async function sessionCommandInboxWorkflow(input: {
  readonly sessionId?: string;
  readonly token: string;
}): Promise<void> {
  "use workflow";

  const sessionId = input.sessionId ?? getWorkflowMetadata().workflowRunId;
  const inbox = createSessionInbox(workflowInboxTransport(sessionId));

  try {
    await inbox.claimSessionHook(sessionCommandHookToken(sessionId));
    await inbox.claimSessionHook(input.token);
    while (true) {
      const payload = await inbox.next();
      if (payload === undefined || payload.kind === "reset") return;
    }
  } finally {
    await inbox.dispose();
  }
}

export async function parkedAnchorWorkflow(input: { readonly token: string }): Promise<void> {
  "use workflow";

  using gate = createHook<void>({ token: input.token });
  await gate;
}

export async function parkedTaskRunWorkflow(input: { readonly token: string }): Promise<unknown> {
  "use workflow";

  using control = createHook<unknown>({ token: input.token });
  return await control;
}
