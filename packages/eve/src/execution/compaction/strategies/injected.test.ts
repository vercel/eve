import { describe, expect, it } from "vitest";

import type { StoredHistoryMessage } from "#shared/history-message.js";
import { withoutInjected } from "./injected.js";

const user = (content: string): StoredHistoryMessage => ({ content, kind: "user", role: "user" });
const assistant = (content: string): StoredHistoryMessage => ({ content, role: "assistant" });

describe("withoutInjected", () => {
  it("drops eve's injected messages and keeps the conversation", () => {
    const history: StoredHistoryMessage[] = [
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
    const history: StoredHistoryMessage[] = [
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
    const history: StoredHistoryMessage[] = [
      {
        content: "Summary of our conversation so far:\n\nAlice asked for the report.",
        kind: "context.compaction",
        role: "user",
        summary: true,
      } as StoredHistoryMessage,
      assistant("Here is the next step."),
      user("Thanks."),
    ];

    expect(withoutInjected(history)).toEqual([
      assistant("Here is the next step."),
      user("Thanks."),
    ]);
  });
});
