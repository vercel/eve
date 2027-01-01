import { relayEvent } from "#channel/relay-event.js";
import type { SubagentInteractionHookPayload } from "#channel/types.js";
import type {
  WorkflowToolAskRequest,
  WorkflowToolRunRequestMessage,
} from "#execution/tools/workflow/messages.js";
import {
  workflowToolRunFailureOutput,
  workflowToolRunOutcomeToToolResult,
} from "#execution/tools/workflow/outcome.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";

export { workflowToolRunFailureOutput, workflowToolRunOutcomeToToolResult };

export function workflowAskPayload(
  message: WorkflowToolRunRequestMessage & { readonly request: WorkflowToolAskRequest },
): SubagentInteractionHookPayload {
  const { from, replyTo } = message;
  const authored = message.request.request;
  if (typeof authored.prompt !== "string" || authored.prompt.length === 0) {
    throw new TypeError("A workflow tool run request needs a non-empty `prompt`.");
  }
  const request: { -readonly [K in keyof InteractionRequest]: InteractionRequest[K] } = {
    kind: "question",
    prompt: authored.prompt,
  };
  if (authored.allowFreeform !== undefined) request.allowFreeform = authored.allowFreeform;
  if (authored.display !== undefined) request.display = authored.display;
  if (authored.title !== undefined) request.title = authored.title;
  if (authored.options !== undefined) request.options = [...authored.options];
  if (authored.initialOptionId !== undefined) request.initialOptionId = authored.initialOptionId;
  return {
    callId: from.callId,
    childSessionId: from.runId,
    events: [
      relayEvent("interaction.opened", {
        interactionId: replyTo,
        origin: {
          call: { callId: from.callId, input: from.input, name: from.toolName },
          interactionId: replyTo,
          sessionId: from.runId,
        },
        request,
        subject: { callId: from.callId },
      }),
    ],
    kind: "subagent-interaction",
    route: { childContinuationToken: replyTo },
    subagentName: from.toolName,
  };
}
