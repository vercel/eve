import type { EveModelMessage } from "eve/experimental/harness";

export interface AuditedModelMessage {
  readonly role: string;
  readonly text: string;
}

export interface AuditedModelCall {
  readonly step: number;
  readonly purpose: string;
  readonly messages: readonly AuditedModelMessage[];
}

export interface AuditedSessionCalls {
  readonly calls: readonly AuditedModelCall[];
}

// Agent hooks and HTTP channels load in separate bundles, so they share the
// buffer globally, keyed by session ID so concurrent evals stay isolated.
const sessions = ((globalThis as Record<symbol, unknown>)[
  Symbol.for("agent-basic-runtime.request-audit")
] ??= new Map()) as Map<string, AuditedModelCall[]>;

function extractText(content: EveModelMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => {
      if (part.type === "text" && typeof part.text === "string") return part.text;
      if (
        part.type === "provider-opaque" &&
        typeof part.payload === "object" &&
        part.payload !== null &&
        "type" in part.payload &&
        part.payload.type === "text" &&
        "text" in part.payload &&
        typeof part.payload.text === "string"
      ) {
        return part.payload.text;
      }
      return "";
    })
    .join("");
}

export function recordAuditedModelCall(
  sessionId: string,
  step: number,
  purpose: string,
  messages: readonly EveModelMessage[],
): void {
  let calls = sessions.get(sessionId);
  if (calls === undefined) {
    calls = [];
    sessions.set(sessionId, calls);
    if (sessions.size > 64) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
  }
  calls.push({
    step,
    purpose,
    messages: messages.map((message) => ({
      role: message.role,
      text: extractText(message.content),
    })),
  });
  while (calls.length > 32) calls.shift();
}

export function readAuditedModelCalls(sessionId: string): AuditedSessionCalls {
  return { calls: [...(sessions.get(sessionId) ?? [])] };
}
