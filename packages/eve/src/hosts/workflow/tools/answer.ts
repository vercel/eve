import type { SessionAuthContext } from "#channel/types.js";
import type {
  WorkflowToolRunAnswer,
  WorkflowToolRunControlMessage,
} from "#execution/tools/workflow/messages.js";
import type { WorkflowAskRoute } from "#harness/hitl/relays.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import type { Answer } from "#shared/input.js";
import type { Principal } from "#protocol/session-events/envelope.js";

export { principalOf } from "#execution/session/delivery-facts.js";

export async function sendWorkflowAskAnswers(
  route: WorkflowAskRoute,
  responses: readonly Answer[] | undefined,
  responder?: Principal,
  responderAuth?: SessionAuthContext,
): Promise<void> {
  for (const response of responses ?? []) {
    const { optionId, text } = response;
    const answered: WorkflowToolRunAnswer =
      responder === undefined
        ? { optionId, status: "answered", text }
        : { optionId, responder, status: "answered", text };
    const answer: WorkflowToolRunControlMessage = {
      kind: "answer",
      requestId: response.interactionId,
      ...(responderAuth !== undefined && { responderAuth }),
      response: answered,
    };
    await resumeRoutedHook(route.control, answer);
  }
}
