import { jsonSchema, type TextStreamPart, type ToolSet } from "ai";
import { expect, it, vi } from "vitest";

import { emitStreamContent } from "#execution/model-port/stream/emission.js";
import { callStarted } from "#harness/call-facts.js";
import { eventsOf } from "#harness/publication.js";
import { commitOf } from "#harness/session-machine/commit.js";
import { eachEvent } from "#testing/session-machine.js";
import type { SessionEvent } from "#protocol/session-event.js";

it("publishes a provider call before its delayed result arrives", async () => {
  vi.useFakeTimers();
  try {
    const events: SessionEvent[] = [];
    const result = Promise.withResolvers<void>();
    const call = {
      input: { query: "weather" },
      providerExecuted: true,
      toolCallId: "search-1",
      toolName: "web_search",
    } as const;
    async function* stream(): AsyncGenerator<TextStreamPart<ToolSet>> {
      yield { ...call, type: "tool-call" };
      await result.promise;
      yield { ...call, output: { matches: 1 }, type: "tool-result" };
    }

    const emission = emitStreamContent(
      eachEvent(async (event) => {
        events.push(event);
      }),
      { runId: "run_0", sequence: 0, sessionStarted: true, stepIndex: 0, turnId: "turn_0" },
      stream(),
    );
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(events.map((event) => event.type)).toEqual(["call.requested", "call.started"]);
    } finally {
      result.resolve();
    }
    await emission;
    expect(events.map((event) => event.type)).toEqual([
      "call.requested",
      "call.started",
      "call.settled",
    ]);
    expect(events.at(-1)?.data).toMatchObject({ callId: "search-1", outcome: "completed" });
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { label: false as const, previews: 0, hidden: true },
  { label: undefined, previews: 1, hidden: undefined },
])("introduces an invalid call with label=$label", async ({ label, previews, hidden }) => {
  const events: SessionEvent[] = [];
  async function* stream() {
    yield* [
      { id: "call-react", toolName: "react", type: "tool-input-start" },
      { delta: "[1]", id: "call-react", type: "tool-input-delta" },
      { id: "call-react", type: "tool-input-end" },
      { input: "[1]", toolCallId: "call-react", toolName: "react", type: "tool-call" },
      { finishReason: "tool-calls", type: "finish-step" },
    ] as TextStreamPart<ToolSet>[];
  }

  await emitStreamContent(
    eachEvent(async (event) => {
      events.push(event);
    }),
    { runId: "run_0", sequence: 0, sessionStarted: true, stepIndex: 0, turnId: "turn_0" },
    stream(),
    {
      excludedActionToolNames: new Set(),
      sessionCall: () => undefined,
      tools: new Map([
        [
          "react",
          {
            description: "React to Alice's message with an emoji.",
            inputSchema: jsonSchema({ type: "object" }),
            label,
            name: "react",
          },
        ],
      ]),
    },
  );

  expect(events.filter((event) => event.type === "call.input")).toHaveLength(previews);
  const requested = events.find((event) => event.type === "call.requested");
  expect(requested?.data).toMatchObject({ inputError: { code: "INVALID_TOOL_INPUT" } });
  expect(requested?.type === "call.requested" && requested.data.capability.hidden).toBe(hidden);
});

it("waits for eager onToolCall publications to finish writing before resolving", async () => {
  const delivered: string[] = [];
  const releaseRequested = Promise.withResolvers<void>();
  const releaseStarted = Promise.withResolvers<void>();
  const holdStream = Promise.withResolvers<void>();
  let eagerPublishResolved = false;
  let eagerPublishPromise: Promise<void> | undefined;

  async function* stream(): AsyncGenerator<TextStreamPart<ToolSet>> {
    yield {
      input: { city: "NYC" },
      toolCallId: "call_eager",
      toolName: "weather",
      type: "tool-call",
    };
    await holdStream.promise;
    yield { finishReason: "tool-calls", type: "finish-step" } as TextStreamPart<ToolSet>;
  }

  const emission = emitStreamContent(
    async (publication) => {
      for (const event of eventsOf(publication)) {
        if (event.type === "call.requested") await releaseRequested.promise;
        if (event.type === "call.started") await releaseStarted.promise;
        delivered.push(event.type);
      }
    },
    { runId: "run_0", sequence: 0, sessionStarted: true, stepIndex: 0, turnId: "turn_0" },
    stream(),
    {
      excludedActionToolNames: new Set(),
      onToolCall: (toolCall, publish) => {
        eagerPublishPromise = publish(commitOf([callStarted(toolCall.toolCallId)])).then(() => {
          eagerPublishResolved = true;
        });
      },
      sessionCall: () => undefined,
      tools: new Map([
        [
          "weather",
          {
            description: "Look up weather.",
            inputSchema: jsonSchema({ type: "object" }),
            name: "weather",
          },
        ],
      ]),
    },
  );

  await vi.waitFor(() => expect(eagerPublishPromise).toBeDefined());
  await Promise.resolve();
  expect(delivered).toEqual([]);
  expect(eagerPublishResolved).toBe(false);

  releaseRequested.resolve();
  await vi.waitFor(() => expect(delivered).toEqual(["call.requested"]));
  expect(eagerPublishResolved).toBe(false);

  releaseStarted.resolve();
  await eagerPublishPromise;
  expect(eagerPublishResolved).toBe(true);
  expect(delivered).toEqual(["call.requested", "call.started"]);

  holdStream.resolve();
  await emission;
});

it("classifies text streamed before a tool with textBefore: 'reply' as phase 'reply'", async () => {
  const events: SessionEvent[] = [];
  async function* stream(): AsyncGenerator<TextStreamPart<ToolSet>> {
    yield { id: "t1", text: "Here is your answer.", type: "text-delta" };
    yield { input: {}, toolCallId: "call-reply", toolName: "hand_off", type: "tool-call" };
    yield { id: "t2", text: "Checking details...", type: "text-delta" };
    yield { input: {}, toolCallId: "call-normal", toolName: "lookup", type: "tool-call" };
  }

  await emitStreamContent(
    eachEvent(async (event) => {
      events.push(event);
    }),
    { runId: "run_0", sequence: 0, sessionStarted: true, stepIndex: 0, turnId: "turn_0" },
    stream(),
    {
      excludedActionToolNames: new Set(),
      sessionCall: () => undefined,
      tools: new Map([
        [
          "hand_off",
          {
            description: "Hand off.",
            inputSchema: jsonSchema({ type: "object" }),
            name: "hand_off",
            textBefore: "reply",
          },
        ],
        [
          "lookup",
          {
            description: "Lookup.",
            inputSchema: jsonSchema({ type: "object" }),
            name: "lookup",
          },
        ],
      ]),
    },
  );

  const completed = events.filter((event) => event.type === "content.completed");
  expect(completed).toHaveLength(2);
  expect(completed[0]?.data).toMatchObject({ phase: "reply", value: "Here is your answer." });
  expect(completed[1]?.data).toMatchObject({ phase: "narration", value: "Checking details..." });
});
