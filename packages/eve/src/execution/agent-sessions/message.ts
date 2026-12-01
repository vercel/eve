import type { SubagentInteractionHookPayload } from "#channel/types.js";
import type { RemoteAgentBinding } from "#eve-channel/support.js";
import type { WorkflowToolRunRef } from "#execution/tools/workflow/messages.js";
import type { WorkflowToolRunInbox } from "#execution/tools/workflow/owner.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import {
  MAX_MESSAGE_PARTS,
  type MessageContent,
  type MessagePart,
} from "#shared/message-content.js";

export type AgentSessionRequest = SubagentInteractionHookPayload;

export function normalizeAgentMessage(
  message: MessageContent<string | URL>,
): string | readonly (MessagePart<string> & JsonObject)[] {
  if (typeof message === "string") {
    if (message.trim() === "")
      throw new TypeError("ctx.agent().send() requires a non-empty message.");
    return message;
  }
  if (!Array.isArray(message) || message.length === 0 || message.length > MAX_MESSAGE_PARTS) {
    throw new TypeError("ctx.agent().send() requires text or between 1 and 64 text/file parts.");
  }
  const parts = message.map((part: MessagePart<string | URL>): MessagePart<string> & JsonObject => {
    if (part.type === "text" && typeof part.text === "string")
      return { type: "text", text: part.text };
    const invalidFile = () =>
      new TypeError(
        "ctx.agent().send() file parts require an HTTP(S) URL, not inline bytes or base64.",
      );
    if (part.type !== "file" || (typeof part.data !== "string" && !(part.data instanceof URL)))
      throw invalidFile();
    let url: URL;
    try {
      url = new URL(String(part.data));
    } catch {
      throw invalidFile();
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw invalidFile();
    const file: Record<string, JsonValue> & { type: "file"; data: string; mediaType: string } = {
      type: "file",
      data: url.href,
      mediaType: part.mediaType,
    };
    if (part.filename !== undefined) file.filename = part.filename;
    return file;
  });
  if (!parts.some((part) => part.type === "file" || part.text.trim() !== "")) {
    throw new TypeError("ctx.agent().send() requires a non-empty message.");
  }
  return parts;
}

export async function forwardAgentSessionRequest(input: {
  readonly from: WorkflowToolRunRef;
  readonly owner: WorkflowToolRunInbox;
  readonly replyTo: string;
  readonly request: AgentSessionRequest;
  readonly remote?: RemoteAgentBinding & { readonly sessionId: string };
  readonly sessionKey: string;
}): Promise<void> {
  const { from, remote } = input;
  const request =
    remote === undefined ? input.request : remoteRequest(input.request, input.sessionKey);
  const route =
    request.route === undefined
      ? undefined
      : {
          ...request.route,
          ...(request.route.childSessionInbox?.sessionId !== request.childSessionId && {
            childSessionInbox: undefined,
          }),
          ...(remote !== undefined && { remote }),
        };
  await input.owner.send({
    from,
    kind: "request",
    replyTo: input.replyTo,
    request: { event: route === undefined ? request : { ...request, route }, kind: "relay" },
  });
}

function remoteRequest(request: AgentSessionRequest, sessionKey: string): AgentSessionRequest {
  return {
    ...request,
    events: request.events.map((event): AgentSessionRequest["events"][number] => {
      const interactionId = `${sessionKey}/${event.data.interactionId}`;
      switch (event.type) {
        case "interaction.opened": {
          const origin = {
            sessionId: request.childSessionId,
            ...event.data.origin,
            interactionId: event.data.interactionId,
          };
          const signIn = event.data.request.signIn;
          if (signIn === undefined)
            return { ...event, data: { ...event.data, interactionId, origin } };
          const { grant: _grant, waitsOn: _waitsOn, ...claimed } = signIn;
          const asked = { ...event.data.request, signIn: claimed };
          return { ...event, data: { ...event.data, interactionId, origin, request: asked } };
        }
        case "interaction.settled":
          return { ...event, data: { ...event.data, interactionId } };
        case "response.admitted":
          return { ...event, data: { ...event.data, interactionId } };
        case "response.settled":
          return { ...event, data: { ...event.data, interactionId } };
      }
    }),
  };
}
