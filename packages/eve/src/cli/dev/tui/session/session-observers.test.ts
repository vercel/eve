import { describe, expect, it, vi } from "vitest";

import type { ConversationState } from "#client/conversation-state.js";
import { emptySessionView } from "#protocol/session-projection/public-view.js";

import type { DevDiagnostics } from "../../diagnostics.js";
import { SessionObservers } from "./session-observers.js";

function conversationWithRegistryHandoff(callId: string, address: string): ConversationState {
  const childConversation: ConversationState = {
    view: emptySessionView(),
    messages: [
      {
        id: "m1",
        role: "assistant",
        parts: [
          {
            type: "tool",
            kind: "tool",
            callId: `fail-${callId}`,
            stepIndex: 0,
            name: "bash",
            label: "bash",
            state: "failed",
            error: { code: "tool_error", message: "boom" },
          },
          {
            type: "tool",
            kind: "tool",
            callId,
            stepIndex: 0,
            name: "registry_add",
            label: "registry_add",
            state: "completed",
            output: {
              status: "needs-terminal",
              address,
            },
          },
        ],
      },
    ],
    agents: {},
  };
  return {
    view: emptySessionView(),
    messages: [],
    agents: {
      "self-mod": {
        sessionId: "child-1",
        name: "self-modification__modify",
        owner: { callId: "owner-1" },
        observation: {
          status: "following",
          conversation: childConversation,
          position: 1,
          caughtUp: true,
        },
      },
    },
  };
}

describe("SessionObservers.reset", () => {
  it("clears pending setups, active setup, reported error, and recorded agent tool failures", () => {
    const append = vi.fn();
    const diagnostics: DevDiagnostics = {
      displayPath: ".eve/logs/dev.log",
      append,
      recordPrompt: vi.fn(),
      recordStepUsage: vi.fn(),
      recordToolCall: vi.fn(),
      recordSubagentDispatch: vi.fn(),
      reportStats: vi.fn(),
      subscribeLogRecords: vi.fn(),
      unsubscribeLogRecords: vi.fn(),
      close: vi.fn(async () => {}),
    };
    const observers = new SessionObservers({ diagnostics, appRoot: "/app" });
    const err = new Error("session failed");

    observers.setActiveRegistrySetup("channel/slack");
    observers.markReportedError(err);
    observers.queueRegistryHandoffs(conversationWithRegistryHandoff("call-1", "channel/telegram"));
    observers.recordAgentToolFailures(
      conversationWithRegistryHandoff("call-1", "channel/telegram"),
    );

    expect(observers.hasPendingRegistrySetups).toBe(true);
    expect(observers.isReportedError(err)).toBe(true);
    expect(append).toHaveBeenCalledTimes(1);

    observers.reset();

    expect(observers.hasPendingRegistrySetups).toBe(false);
    expect(observers.shiftRegistrySetup()).toBeUndefined();
    expect(observers.isReportedError(err)).toBe(false);
    expect(observers.markReportedError(err)).toBe(true);

    observers.queueRegistryHandoffs(conversationWithRegistryHandoff("call-2", "channel/slack"));
    expect(observers.shiftRegistrySetup()).toBe("channel/slack");

    observers.recordAgentToolFailures(
      conversationWithRegistryHandoff("call-1", "channel/telegram"),
    );
    expect(append).toHaveBeenCalledTimes(2);
  });
});
