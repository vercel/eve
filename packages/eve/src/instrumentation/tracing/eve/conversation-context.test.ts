import { describe, expect, it } from "vitest";
import { ROOT_CONTEXT } from "#compiled/@opentelemetry/api/index.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ConversationIdKey } from "#context/keys.js";
import { readConversationId, resolveConversationId } from "#context/conversation-identity.js";
import {
  readConversationBaggage,
  traceSessionIdFromContext,
  withOperationTraceContext,
  writeConversationBaggage,
} from "#instrumentation/tracing/eve/conversation-context.js";

describe("conversation correlation", () => {
  it("round-trips correlation independently of policy baggage", () => {
    const baggage = writeConversationBaggage("eve.audience=private;ceiling=i0o0", "root/session");
    expect(readConversationBaggage(baggage!)).toBe("root/session");
    expect(baggage).toContain("eve.audience=private;ceiling=i0o0");
  });

  it("carries the trace session independently of the current run", () => {
    const context = withOperationTraceContext(ROOT_CONTEXT, {
      rootSessionId: "root-session",
      sessionId: "child-run",
      traceSessionId: "trace-session",
    });

    expect(traceSessionIdFromContext(context)).toBe("trace-session");
  });

  it("rejects malformed, duplicate, oversized, and unsafe identifiers", () => {
    expect(readConversationBaggage("eve.conversation.id")).toBeUndefined();
    expect(readConversationBaggage("eve.conversation.id=%ZZ")).toBeUndefined();
    expect(readConversationBaggage("eve.conversation.id=a,eve.conversation.id=b")).toBeUndefined();
    expect(readConversationId("a".repeat(1025))).toBeUndefined();
    expect(readConversationId("a\nb")).toBeUndefined();
    expect(readConversationId("\ud800")).toBeUndefined();
  });

  it.each(["\u0000", "\u001f", "\u007f", "\u0080", "\u009f", "\u2028", "\u2029"])(
    "rejects control or line-separator %j even when percent-encoded",
    (character) => {
      expect(readConversationId(`before${character}after`)).toBeUndefined();
      expect(
        readConversationBaggage(`eve.conversation.id=${encodeURIComponent(character)}`),
      ).toBeUndefined();
    },
  );

  it("leaves configured baggage unchanged when no valid replacement is available", () => {
    const baggage = "vendor=value, eve.conversation.id=operator";
    expect(writeConversationBaggage(baggage, undefined)).toBe(baggage);
    expect(writeConversationBaggage(baggage, "\n")).toBe(baggage);
    expect(writeConversationBaggage(baggage, "session")).toBe(
      "vendor=value,eve.conversation.id=session",
    );
  });

  it("does not derive an established conversation from privileged lineage", () => {
    const ctx = new ContextContainer();
    ctx.set(ConversationIdKey, "original-conversation");
    contextStorage.run(ctx, () => {
      expect(resolveConversationId("independent-remote-root")).toBe("original-conversation");
    });
  });
});
