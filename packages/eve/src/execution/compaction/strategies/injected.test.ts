import { describe, expect, it } from "vitest";

import type { EveModelMessage } from "#shared/eve-message.js";
import { withoutInjected } from "./injected.js";

const user = (content: string): EveModelMessage => ({ content, kind: "user", role: "user" });
const assistant = (content: string): EveModelMessage => ({ content, role: "assistant" });

describe("withoutInjected", () => {
  it("drops eve's injected messages and keeps the conversation", () => {
    const history: EveModelMessage[] = [
      { content: "Remembered.", kind: "memory.load", role: "user" },
      { content: "Be brief.", kind: "context.instruction", role: "user" },
      user("Alice asks for the report."),
      assistant("Here it is."),
    ];

    expect(withoutInjected(history)).toEqual([
      user("Alice asks for the report."),
      assistant("Here it is."),
    ]);
  });

  it("drops the previous checkpoint's summary with its marker", () => {
    const history: EveModelMessage[] = [
      { content: "Summary of our conversation so far:", kind: "context.compaction", role: "user" },
      assistant("Alice asked for the report."),
      user("Thanks, keep going."),
      assistant("Continuing."),
    ];

    expect(withoutInjected(history)).toEqual([
      user("Thanks, keep going."),
      assistant("Continuing."),
    ]);
  });

  it("drops a single summary:true checkpoint without dropping a real assistant message after it", () => {
    const history: EveModelMessage[] = [
      {
        content: "Summary of our conversation so far:\n\nAlice asked for the report.",
        kind: "context.compaction",
        role: "user",
        summary: true,
      },
      assistant("Here is the next step."),
      user("Thanks."),
    ];

    expect(withoutInjected(history)).toEqual([
      assistant("Here is the next step."),
      user("Thanks."),
    ]);
  });

  it("drops injected assistant and tool messages that turnContext marked via origin", () => {
    const injectedAssistant: EveModelMessage = {
      content: "Injected turn instructions.",
      origin: "injected",
      role: "assistant",
    };
    const injectedTool: EveModelMessage = {
      content: [
        {
          callId: "call_1",
          output: "injected tool output",
          outputKind: "text",
          toolName: "read",
          type: "tool-result",
        },
      ],
      origin: "injected",
      role: "tool",
    };

    const history: EveModelMessage[] = [injectedAssistant, injectedTool, assistant("Real reply.")];

    expect(withoutInjected(history)).toEqual([assistant("Real reply.")]);
  });
});
