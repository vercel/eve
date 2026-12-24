import { describe, expect, it, vi } from "vitest";

import {
  CONTENT_ATTRIBUTE_LIMIT,
  createContentSerializer,
  genAiInputMessagesAttribute as serializeInputMessages,
  genAiOutputMessagesAttribute,
  genAiSystemInstructionsAttribute,
  genAiToolDefinitionsAttribute,
  toolResultsContentAttribute,
} from "./serialization.js";
const genAiInputMessagesAttribute = (messages: unknown) =>
  serializeInputMessages(messages, (kind) => (typeof kind === "string" ? kind : undefined));

const FRAMEWORK_MESSAGE_KINDS = [
  "context.instruction",
  "context.state",
  "context.compaction",
  "memory.load",
  "execution.continuation",
  "execution.retry",
] as const;

describe("GenAI message attributes", () => {
  it.each([
    ["Buffer", () => Buffer.alloc(64, 97)],
    ["Uint8Array", () => new Uint8Array(64).fill(97)],
    ["base64", () => "a".repeat(CONTENT_ATTRIBUTE_LIMIT * 2)],
    ["data URL", () => `data:image/png;base64,${"a".repeat(CONTENT_ATTRIBUTE_LIMIT * 2)}`],
  ] as const)("omits %s attachment payloads", (_, createData) => {
    const data = createData();
    const entries = Object.entries;
    let binaryEnumerations = 0;
    const spy = vi.spyOn(Object, "entries").mockImplementation((value) => {
      if (value === data) binaryEnumerations += 1;
      return entries(value);
    });

    let attribute: string | undefined;
    try {
      attribute = genAiInputMessagesAttribute([
        {
          role: "user",
          content: [
            { type: "text", text: "Summarize file." },
            { type: "file", mediaType: "application/octet-stream", filename: "test.bin", data },
          ],
        },
      ])?.json;
    } finally {
      spy.mockRestore();
    }

    expect(binaryEnumerations).toBe(0);
    expect(attribute).toBe(
      '[{"parts":[{"content":"Summarize file.","type":"text"},{"type":"file"}],"role":"user"}]',
    );
  });

  it("preserves every user-message kind in the GenAI input attribute", () => {
    expect(
      genAiInputMessagesAttribute([
        { content: "A real user message.", kind: "user", role: "user" },
        {
          content: "Continue the interrupted turn.",
          kind: "execution.continuation",
          role: "user",
        },
      ])?.json,
    ).toBe(
      '[{"kind":"user","parts":[{"content":"A real user message.","type":"text"}],"role":"user"},{"kind":"execution.continuation","parts":[{"content":"Continue the interrupted turn.","type":"text"}],"role":"user"}]',
    );
  });

  it.each(FRAMEWORK_MESSAGE_KINDS)("preserves %s in the GenAI input attribute", (kind) => {
    const attribute = genAiInputMessagesAttribute([
      { content: "Framework message.", kind, role: "user" },
    ])?.json;

    expect(JSON.parse(attribute!)).toEqual([
      {
        kind,
        parts: [{ content: "Framework message.", type: "text" }],
        role: "user",
      },
    ]);
  });

  it.each([
    ["only", [{ content: "x".repeat(CONTENT_ATTRIBUTE_LIMIT + 1), role: "user" }], undefined, 0],
    [
      "newest",
      [
        { content: "older message", role: "assistant" },
        {
          content: "x".repeat(CONTENT_ATTRIBUTE_LIMIT * 2),
          kind: "context.state",
          role: "user",
        },
      ],
      "context.state",
      1,
    ],
  ] as const)(
    "keeps a truncated %s message when it alone exceeds the cap",
    (_, messages, kind, omitted) => {
      const result = genAiInputMessagesAttribute(messages);

      expect(result).toBeDefined();
      expect(result!.omitted).toBe(omitted);
      expect(result!.json.length).toBeLessThanOrEqual(CONTENT_ATTRIBUTE_LIMIT);
      const parsed = JSON.parse(result!.json) as Array<Record<string, unknown>>;
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({
        parts: [{ content: expect.stringMatching(/… \[truncated\]$/u), type: "text" }],
        role: "user",
      });
      expect(parsed[0]?.kind).toBe(kind);
      expect(result!.json).not.toContain("older message");
    },
  );

  it("truncates escape-heavy megabyte payloads without re-encoding every cut", () => {
    const started = performance.now();
    const input = genAiInputMessagesAttribute([
      { content: "\\\n".repeat(1_000_000), role: "user" },
      { content: "keep this newest message", role: "user" },
    ]);
    const instructions = genAiSystemInstructionsAttribute("\\\n".repeat(1_000_000));
    const elapsed = performance.now() - started;

    expect(input).toBeDefined();
    expect(input!.omitted).toBe(1);
    expect(input!.json.length).toBeLessThanOrEqual(CONTENT_ATTRIBUTE_LIMIT);
    expect(input!.json).toContain("keep this newest message");
    expect(instructions).toBeDefined();
    expect(instructions!.length).toBeLessThanOrEqual(CONTENT_ATTRIBUTE_LIMIT);
    expect(instructions!).toContain("… [truncated]");
    // @timing-ok: linear-time guard over 1M-character attributes; quadratic truncation takes minutes
    expect(elapsed).toBeLessThan(2_000);
  });

  it("formats model input, output, and system instructions for inspectors", () => {
    expect(
      genAiInputMessagesAttribute([
        { content: "hello", kind: "user", role: "user" },
        {
          content: [
            {
              input: { message: "echo" },
              toolCallId: "call-1",
              toolName: "delegate",
              type: "tool-call",
            },
          ],
          role: "assistant",
        },
      ])?.json,
    ).toBe(
      '[{"kind":"user","parts":[{"content":"hello","type":"text"}],"role":"user"},{"parts":[{"arguments":{"message":"echo"},"id":"call-1","name":"delegate","type":"tool_call"}],"role":"assistant"}]',
    );
    expect(genAiSystemInstructionsAttribute("Be concise.")).toBe(
      '[{"content":"Be concise.","type":"text"}]',
    );
    expect(
      genAiOutputMessagesAttribute(
        [
          { text: "Working.", type: "text" },
          {
            callId: "call-1",
            input: { message: "echo" },
            toolName: "delegate",
            type: "tool-call",
          },
        ],
        "tool-calls",
      ),
    ).toBe(
      '[{"finish_reason":"tool_call","parts":[{"content":"Working.","type":"text"},{"arguments":{"message":"echo"},"id":"call-1","name":"delegate","type":"tool_call"}],"role":"assistant"}]',
    );
  });

  it.each([
    [
      "near the limit",
      "line of instructions\n".repeat(Math.ceil((CONTENT_ATTRIBUTE_LIMIT + 64) / 22)),
    ],
    ["over the limit", "x".repeat(CONTENT_ATTRIBUTE_LIMIT * 2)],
    ["escape-heavy", "\\\n".repeat(Math.ceil((CONTENT_ATTRIBUTE_LIMIT + 64) / 4))],
  ])("keeps %s system instructions as valid capped JSON", (_, instructions) => {
    const attribute = genAiSystemInstructionsAttribute(instructions);

    expect(attribute).toBeDefined();
    expect(attribute!.length).toBeLessThanOrEqual(CONTENT_ATTRIBUTE_LIMIT);
    const parsed = JSON.parse(attribute!) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ type: "text" });
    expect(parsed[0]?.content).toEqual(expect.stringContaining("… [truncated]"));
  });

  it("marks a message truncated when oversized non-text parts are omitted", () => {
    const attribute = genAiInputMessagesAttribute([
      {
        content: [
          { text: "partial assistant answer", type: "text" },
          {
            input: { payload: "x".repeat(CONTENT_ATTRIBUTE_LIMIT) },
            toolCallId: "call-1",
            toolName: "delegate",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
    ])?.json;

    expect(attribute).toBeDefined();
    expect(attribute!.length).toBeLessThanOrEqual(CONTENT_ATTRIBUTE_LIMIT);
    const parsed = JSON.parse(attribute!) as Array<Record<string, unknown>>;
    expect(parsed).toEqual([
      {
        parts: [{ content: "partial assistant answer… [truncated]", type: "text" }],
        role: "assistant",
      },
    ]);
  });
});

describe("genAiOutputMessagesAttribute", () => {
  it("truncates an oversized response instead of dropping it", () => {
    const attribute = genAiOutputMessagesAttribute(
      [{ text: "x".repeat(CONTENT_ATTRIBUTE_LIMIT * 2), type: "text" }],
      "stop",
    );
    expect(attribute).toBeDefined();
    expect(attribute!.length).toBeLessThanOrEqual(CONTENT_ATTRIBUTE_LIMIT);
    const [message] = JSON.parse(attribute!) as {
      finish_reason: string;
      role: string;
      parts: { content: string }[];
    }[];
    expect(message).toMatchObject({ finish_reason: "stop", role: "assistant" });
    expect(message!.parts[0]!.content).toContain("… [truncated]");
  });
});

describe("genAiToolDefinitionsAttribute", () => {
  it("maps AI SDK input schemas to GenAI parameters", () => {
    expect(
      genAiToolDefinitionsAttribute([
        {
          description: "Get the current weather.",
          inputSchema: {
            properties: { city: { type: "string" } },
            required: ["city"],
            type: "object",
          },
          name: "get_weather",
        },
      ]),
    ).toBe(
      '[{"name":"get_weather","description":"Get the current weather.","parameters":{"properties":{"city":{"type":"string"}},"required":["city"],"type":"object"}}]',
    );
  });

  it("drops trailing definitions to keep oversized content valid JSON", () => {
    const attribute = genAiToolDefinitionsAttribute([
      { inputSchema: { type: "object" }, name: "first" },
      {
        description: "x".repeat(CONTENT_ATTRIBUTE_LIMIT),
        inputSchema: { type: "object" },
        name: "oversized",
      },
      { inputSchema: { type: "object" }, name: "last" },
    ]);

    expect(attribute).toBeDefined();
    expect(attribute!.length).toBeLessThanOrEqual(CONTENT_ATTRIBUTE_LIMIT);
    expect(JSON.parse(attribute!)).toEqual([{ name: "first", parameters: { type: "object" } }]);
  });

  it("returns undefined when no tool definitions are available", () => {
    expect(genAiToolDefinitionsAttribute([])).toBeUndefined();
    expect(genAiToolDefinitionsAttribute(undefined)).toBeUndefined();
  });
});

describe("toolResultsContentAttribute", () => {
  it("returns the full payload when it fits", () => {
    const json = toolResultsContentAttribute([
      { input: { query: "weather" }, output: { results: ["sunny"] }, toolName: "web_search" },
    ]);
    expect(json).toBe(
      '[{"input":{"query":"weather"},"output":{"results":["sunny"]},"toolName":"web_search"}]',
    );
  });

  it("returns undefined for no results", () => {
    expect(toolResultsContentAttribute([])).toBeUndefined();
  });

  it("keeps oversized payloads valid JSON by capping entry text", () => {
    const json = toolResultsContentAttribute([
      {
        input: { query: "weather" },
        output: { excerpts: "x".repeat(CONTENT_ATTRIBUTE_LIMIT * 2) },
        toolName: "web_search",
      },
    ]);
    expect(json).toBeDefined();
    expect(json!.length).toBeLessThanOrEqual(CONTENT_ATTRIBUTE_LIMIT);
    const parsed = JSON.parse(json!) as Array<Record<string, unknown>>;
    expect(parsed[0]!.toolName).toBe("web_search");
    expect(parsed[0]!.input).toBe('{"query":"weather"}');
    expect(parsed[0]!.output).toContain("… [truncated]");
  });

  it("preserves the error key through truncation", () => {
    const json = toolResultsContentAttribute([
      {
        error: `quota exceeded ${"y".repeat(CONTENT_ATTRIBUTE_LIMIT * 2)}`,
        input: { query: "again" },
        toolName: "web_search",
      },
    ]);
    const parsed = JSON.parse(json!) as Array<Record<string, unknown>>;
    expect(parsed[0]!.error).toContain("quota exceeded");
    expect(parsed[0]!.error).toContain("… [truncated]");
    expect(parsed[0]!.output).toBeUndefined();
  });

  it("splits the budget across many oversized entries", () => {
    const entries = Array.from({ length: 8 }, (_, index) => ({
      input: { index },
      output: "z".repeat(CONTENT_ATTRIBUTE_LIMIT),
      toolName: `tool_${index}`,
    }));
    const json = toolResultsContentAttribute(entries);
    expect(json).toBeDefined();
    expect(json!.length).toBeLessThanOrEqual(CONTENT_ATTRIBUTE_LIMIT);
    const parsed = JSON.parse(json!) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(8);
    expect(parsed[7]!.toolName).toBe("tool_7");
  });

  it("allows disabling truncation via createContentSerializer({ maxAttributeLength: Infinity })", () => {
    const serializer = createContentSerializer({ maxAttributeLength: Infinity });
    const huge = "x".repeat(CONTENT_ATTRIBUTE_LIMIT + 1000);
    expect(serializer.text(huge)).toBe(huge);
    expect(serializer.inputMessages([{ content: huge, role: "user" }])?.json).toContain(huge);
    const results = serializer.toolResults([{ output: huge, toolName: "big" }]);
    expect(results).toContain(huge);
  });
});
