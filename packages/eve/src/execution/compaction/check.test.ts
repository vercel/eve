import { describe, expect, it } from "vitest";

import { createUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import { checkHistory } from "./check.js";
import { checkpointHead } from "./strategies/default-engine.js";

const earlier = createUserMessage("user", "Alice asks for the quarterly report.");
const latest = createUserMessage("user", "Bob asks which sources back the second claim.");
const history: HarnessModelMessage[] = [
  earlier,
  { content: "Here is the report.", role: "assistant" },
  latest,
];
const automatic = { limit: 10_000 };
const manual = { limit: Number.POSITIVE_INFINITY };

function checkpoint(summary: string): HarnessModelMessage[] {
  return checkpointHead(summary) as HarnessModelMessage[];
}

describe("checkHistory", () => {
  it("accepts a checkpoint followed by the turn's input", () => {
    const compacted = [...checkpoint("Alice got her report."), latest];
    expect(checkHistory(history, compacted, automatic)).toEqual(compacted);
  });

  it("lets an automatic result carry the turn's input in its summary", () => {
    const compacted = checkpoint("Bob asked which sources back the second claim.");
    expect(checkHistory(history, compacted, automatic)).toEqual(compacted);
  });

  it("rejects an empty result for a history that had messages", () => {
    expect(() => checkHistory(history, [], manual)).toThrow("is empty");
  });

  it("accepts a checkpoint last, with or without trailing user messages after it", () => {
    const last = [earlier, ...checkpoint("Alice got her report.")];
    expect(checkHistory(history, last, automatic)).toEqual(last);
    const beforeInput = [earlier, ...checkpoint("Alice got her report."), latest];
    expect(checkHistory(history, beforeInput, automatic)).toEqual(beforeInput);
    const beforeQueued = [earlier, ...checkpoint("Alice got her report."), earlier, latest];
    expect(checkHistory(history, beforeQueued, automatic)).toEqual(beforeQueued);
  });

  it("rejects a checkpoint in the middle of the messages", () => {
    const reply: HarnessModelMessage = { content: "Here is the report.", role: "assistant" };
    expect(() =>
      checkHistory(
        history,
        [earlier, ...checkpoint("Alice got her report."), reply, latest],
        manual,
      ),
    ).toThrow("checkpoint in the middle of the messages");
    expect(() =>
      checkHistory(history, [...checkpoint("One."), earlier, ...checkpoint("Two.")], manual),
    ).toThrow("checkpoint in the middle of the messages");
  });

  it("accepts a checkpoint right after the provider-opaque items that open the history, and nowhere later", () => {
    const record: HarnessModelMessage = {
      content: [{ kind: "provider.opaque", type: "custom" }],
      role: "assistant",
    } as HarnessModelMessage;
    const onRecord = [record, ...checkpoint("Alice got her report."), latest];
    expect(checkHistory(history, onRecord, automatic)).toEqual(onRecord);
    expect(() =>
      checkHistory(
        history,
        [record, latest, ...checkpoint("Late."), { content: "Done.", role: "assistant" }, latest],
        manual,
      ),
    ).toThrow("checkpoint in the middle of the messages");
  });

  it("rejects a call kept without its result, and a result kept without its call", () => {
    const call: HarnessModelMessage = {
      content: [{ input: {}, toolCallId: "call-1", toolName: "search", type: "tool-call" }],
      role: "assistant",
    };
    const result: HarnessModelMessage = {
      content: [
        {
          output: { type: "text", value: "Two cases." },
          toolCallId: "call-1",
          toolName: "search",
          type: "tool-result",
        },
      ],
      role: "tool",
    };
    const before = [...history, call, result];
    expect(() => checkHistory(before, [latest, call], manual)).toThrow("not its result");
    expect(() => checkHistory(before, [latest, result], manual)).toThrow("no earlier message made");
  });

  it("rejects a result placed before its call, and a second result for one call", () => {
    const call: HarnessModelMessage = {
      content: [{ input: {}, toolCallId: "call-1", toolName: "search", type: "tool-call" }],
      role: "assistant",
    };
    const result: HarnessModelMessage = {
      content: [
        {
          output: { type: "text", value: "Two cases." },
          toolCallId: "call-1",
          toolName: "search",
          type: "tool-result",
        },
      ],
      role: "tool",
    };
    const before = [...history, call, result];
    expect(() => checkHistory(before, [latest, result, call], manual)).toThrow(
      "no earlier message made",
    );
    expect(() => checkHistory(before, [latest, call, result, result], manual)).toThrow(
      "a second time",
    );
  });

  it("rejects dropping either half of a provider-executed exchange", () => {
    const call: HarnessModelMessage = {
      content: [
        {
          input: {},
          providerExecuted: true,
          toolCallId: "search-1",
          toolName: "web_search",
          type: "tool-call",
        },
      ],
      role: "assistant",
    };
    const result: HarnessModelMessage = {
      content: [
        {
          output: { type: "text", value: "Two cases." },
          toolCallId: "search-1",
          toolName: "web_search",
          type: "tool-result",
        },
      ],
      role: "assistant",
    };
    const before = [...history, call, result];
    expect(() => checkHistory(before, [latest, call], manual)).toThrow("not its result");
    expect(() => checkHistory(before, [latest, result], manual)).toThrow("no earlier message made");
    expect(checkHistory(before, [latest, call, result], manual)).toHaveLength(3);
    expect(checkHistory(before, [latest], manual)).toHaveLength(1);
  });

  it("keeps a call that was still pending in the input", () => {
    const pending: HarnessModelMessage = {
      content: [{ input: {}, toolCallId: "call-9", toolName: "search", type: "tool-call" }],
      role: "assistant",
    };
    expect(checkHistory([...history, pending], [latest, pending], manual)).toHaveLength(2);
  });

  it("keeps a provider-executed call that was still pending in the input", () => {
    const pendingProvider: HarnessModelMessage = {
      content: [
        { input: {}, toolCallId: "c1", toolName: "lookup", type: "tool-call" },
        {
          input: {},
          providerExecuted: true,
          toolCallId: "srv-1",
          toolName: "web_search",
          type: "tool-call",
        },
      ],
      role: "assistant",
    };
    const clientResult: HarnessModelMessage = {
      content: [
        {
          output: { type: "text", value: "ok" },
          toolCallId: "c1",
          toolName: "lookup",
          type: "tool-result",
        },
      ],
      role: "tool",
    };
    expect(
      checkHistory(
        [...history, pendingProvider, clientResult],
        [latest, pendingProvider, clientResult],
        manual,
      ),
    ).toHaveLength(3);
  });

  it("rejects an automatic result over the limit", () => {
    expect(() => checkHistory(history, [latest], { limit: 1 })).toThrow("the limit is ~1");
  });

  it("compares calibrated token counts directly against the limit when scaled", () => {
    const denseTool: HarnessModelMessage = {
      content: [
        {
          output: {
            type: "json",
            value: Array.from({ length: 400 }, (_, i) => ({
              id: 339731 + i,
              value: 584113 + i * 113,
            })),
          },
          toolCallId: "call-dense",
          toolName: "lookup",
          type: "tool-result",
        },
      ],
      role: "tool",
    };
    const call: HarnessModelMessage = {
      content: [{ input: {}, toolCallId: "call-dense", toolName: "lookup", type: "tool-call" }],
      role: "assistant",
    };
    const before = [...history, call, denseTool];
    const kept = [latest, call, denseTool];
    const uncalibrated = checkHistory(before, kept, { limit: 100_000, scale: 1.3 });
    expect(uncalibrated).toHaveLength(3);
    expect(() => checkHistory(before, kept, { limit: 3_500, scale: 1.3 })).toThrow(
      "the limit is ~3500",
    );
  });

  it("allows a checkpoint immediately after a leading Anthropic compaction block", () => {
    const anthropicBlock: HarnessModelMessage = {
      content: [
        {
          providerOptions: { anthropic: { signature: "sig_123", type: "compaction" } },
          text: "Compacted.",
          type: "text",
        },
      ],
      role: "assistant",
    };
    expect(
      checkHistory(
        [anthropicBlock, ...history],
        [anthropicBlock, ...checkpoint("Summary"), latest],
        automatic,
      ),
    ).toHaveLength(3);
  });
});
