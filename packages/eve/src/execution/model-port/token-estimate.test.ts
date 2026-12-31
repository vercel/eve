import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import { applyConversationCacheControl } from "#execution/model-port/prompt-cache.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";

function serializedTokens(value: unknown): number {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value) ?? "") / 4);
}

const text = (role: string, value: string) =>
  Object.freeze({ role, content: Object.freeze([Object.freeze({ type: "text", text: value })]) });

describe("estimateTokens", () => {
  const history = [
    text("user", "héllo wörld ✓ ".repeat(40)),
    text("assistant", "a".repeat(1001)),
    Object.freeze({
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "c1", output: { rows: [1, 2, { x: null }] } }],
    }),
    { role: "user", content: 'mutable "quoted" \\ text\n' },
  ];

  it("measures arrays exactly as one JSON document", () => {
    for (const value of [history, [], [undefined, () => 1, null, 3, "s"], [[1, [2]], { a: [] }]]) {
      expect(estimateTokens(value)).toBe(serializedTokens(value));
    }
  });

  it("measures records with array fields exactly as one JSON document", () => {
    const envelope = {
      instructions: "Be brief.",
      messages: history,
      skipped: undefined,
      tools: [{ name: "fetch", description: "Fetch.", inputSchema: { type: "object" } }],
    };
    expect(estimateTokens(envelope)).toBe(serializedTokens(envelope));
    expect(estimateTokens({ messages: [] })).toBe(serializedTokens({ messages: [] }));
    const dictionary: Record<string, unknown> = Object.create(null);
    dictionary["__proto__"] = [1, 2, 3];
    dictionary.messages = history;
    expect(estimateTokens(dictionary)).toBe(serializedTokens(dictionary));
  });

  it("returns the same estimate when frozen messages are measured again", () => {
    const first = estimateTokens(history);
    expect(estimateTokens(history)).toBe(first);
    expect(estimateTokens(history.slice(1))).toBe(serializedTokens(history.slice(1)));
  });

  it("sees changes to messages that are not frozen", () => {
    const message = { role: "user", content: "short" };
    const before = estimateTokens([message]);
    message.content = "much longer content ".repeat(20);
    expect(estimateTokens([message])).toBeGreaterThan(before);
    expect(estimateTokens([message])).toBe(serializedTokens([message]));
  });

  it("measures a frozen message again when a nested part changes", () => {
    const content = [{ type: "tool-result", toolCallId: "c1", output: "short" }];
    const message = Object.freeze({ role: "tool", content });
    const before = estimateTokens([message]);
    content.push({ type: "tool-result", toolCallId: "c2", output: "x".repeat(40_000) });
    expect(estimateTokens([message])).toBe(serializedTokens([message]));
    expect(estimateTokens([message])).toBeGreaterThan(before + 9_000);
  });

  it("measures a frozen message holding a URL or bytes again when they change", () => {
    const url = new URL("https://example.com/a.png");
    const bytes = new Uint8Array(8);
    const message = Object.freeze({
      role: "user",
      content: Object.freeze([
        Object.freeze({ type: "file", mediaType: "text/plain", data: url, bytes }),
      ]),
    });
    estimateTokens([message]);
    url.pathname = "/" + "b".repeat(4000);
    bytes[0] = 100;
    expect(estimateTokens([message])).toBe(serializedTokens([message]));
  });

  it("respects toJSON, functions, and getters without caching dynamic output", () => {
    let payload: string | undefined;
    const item = Object.freeze({ toJSON: () => payload });
    const array = Object.freeze(Object.assign([1, 2], { toJSON: () => payload }));
    const nestedCallable = Object.freeze({
      fn: Object.assign(() => {}, { toJSON: () => payload }),
    });
    const getterObject = Object.freeze({
      get text() {
        return payload;
      },
    });
    const getterArray = Object.freeze(
      Object.defineProperty([], 0, { enumerable: true, get: () => payload }),
    );
    const value = [
      { toJSON: () => undefined },
      item,
      array,
      nestedCallable,
      getterObject,
      getterArray,
    ];
    expect(estimateTokens(value)).toBe(serializedTokens(value));
    expect(estimateTokens(array)).toBe(serializedTokens(array));
    expect(estimateTokens({ messages: array })).toBe(serializedTokens({ messages: array }));
    payload = "x".repeat(4000);
    expect(estimateTokens(value)).toBe(serializedTokens(value));
    expect(estimateTokens(array)).toBe(serializedTokens(array));
    expect(estimateTokens({ messages: array })).toBe(serializedTokens({ messages: array }));
  });

  it("charges more for dense spans without inflating prose inside a tool result", () => {
    const toolResult = (value: unknown) => [
      {
        role: "tool",
        content: [{ type: "tool-result", output: { type: "json", value } }],
      },
    ];
    const prose = "The customer asked for an explanation of the subscription change. ".repeat(100);
    const plain = toolResult({ report: prose });
    const dense = toolResult({
      report: prose,
      records: Array.from({ length: 300 }, (_, i) => ({ id: 339731 + i, value: 584113 + i * 113 })),
    });
    expect(estimateTokens(plain)).toBe(serializedTokens(plain));
    expect(estimateTokens(dense)).toBeGreaterThan(serializedTokens(dense));
    expect(Math.abs(estimateTokens(dense, 1.1) - estimateTokens(dense))).toBeLessThanOrEqual(1);
    expect(estimateTokens(plain, 1.1)).toBe(serializedTokens(plain) * 1.1);
  });

  it("applies dense estimation to hex, CSV, and space-separated short hex IDs in both tool and user messages", () => {
    const hex = "0123456789abcdef".repeat(9_808);
    const spacedHex = Array.from(
      { length: 9_230 },
      (_, i) => `${i.toString(16).padStart(8, "a")}01234567`,
    ).join(" ");
    const csv = Array.from(
      { length: 1_000 },
      (_, i) => `${10_000 + i},${(i * 1.37).toFixed(2)},${(i * 9.13).toFixed(2)},2026-12-23`,
    ).join("\n");
    const proseUser = [
      {
        role: "user",
        content:
          "Please review the summary, keep every rule intact, and note any changes.\n".repeat(40),
      },
    ];

    const userHex = [{ role: "user", content: hex }];
    const toolHex = [
      { role: "tool", content: [{ type: "tool-result", output: { type: "text", value: hex } }] },
    ];
    const toolSpacedHex = [
      {
        role: "tool",
        content: [{ type: "tool-result", output: { type: "text", value: spacedHex } }],
      },
    ];
    const userSpacedHex = [{ role: "user", content: spacedHex }];
    const userCsv = [{ role: "user", content: csv }];

    expect(estimateTokens(proseUser)).toBe(serializedTokens(proseUser));
    expect(estimateTokens(userHex)).toBeGreaterThan(serializedTokens(userHex) * 2);
    expect(Math.abs(estimateTokens(userHex) - estimateTokens(toolHex))).toBeLessThan(100);
    expect(estimateTokens(toolSpacedHex)).toBeGreaterThan(serializedTokens(toolSpacedHex) * 2);
    expect(estimateTokens(userSpacedHex)).toBeGreaterThan(serializedTokens(userSpacedHex) * 2);
    expect(estimateTokens(userCsv)).toBeGreaterThan(serializedTokens(userCsv) * 1.5);
  });

  it("stays monotonic when appending prose to a dense user message", () => {
    const densePrefix = "0123456789abcdef".repeat(625);
    let content = densePrefix;
    let previous = estimateTokens([{ role: "user", content }]);
    for (let i = 0; i < 40; i += 1) {
      content += " ordinary english prose fragment".repeat(25);
      const next = estimateTokens([{ role: "user", content }]);
      expect(next).toBeGreaterThanOrEqual(previous);
      previous = next;
    }
  });

  it("drops wire providerOptions metadata while keeping model-visible tool outputs and file media estimates", () => {
    const baseOpaque = { type: "custom" };
    const opaque = {
      ...baseOpaque,
      providerOptions: {
        openai: { encryptedContent: "x".repeat(5000), itemId: "i" },
        unknownFutureProvider: { opaqueBlob: "Z".repeat(50_000) },
      },
    };
    expect(estimateTokens([opaque])).toBe(estimateTokens([baseOpaque]));
    const baseAssistant = {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call_1",
          toolName: "read_file",
          input: { filePath: "a.ts" },
        },
        {
          type: "reasoning",
          text: "ok",
        },
      ],
    };
    const geminiToolCall = {
      ...baseAssistant,
      providerOptions: {
        anthropic: { cacheControl: { type: "ephemeral" } },
        unknownFutureProvider: { opaqueBlob: "W".repeat(80_000) },
      },
      content: [
        {
          ...baseAssistant.content[0],
          providerOptions: {
            googleVertex: { thoughtSignature: "A".repeat(80_000) },
            vertex: { thoughtSignature: "A".repeat(80_000) },
          },
        },
        {
          ...baseAssistant.content[1],
          providerOptions: {
            anthropic: { signature: "B".repeat(20_000) },
            openai: { reasoningEncryptedContent: "C".repeat(20_000) },
          },
        },
      ],
    };
    expect(estimateTokens([geminiToolCall])).toBe(estimateTokens([baseAssistant]));
    const modelVisibleToolResult = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_1",
          toolName: "read_file",
          output: {
            type: "json",
            value: { providerOptions: { googleVertex: { thoughtSignature: "A".repeat(40_000) } } },
          },
        },
      ],
    };
    expect(estimateTokens([modelVisibleToolResult])).toBeGreaterThan(9_000);
    const file = { type: "file", mediaType: "application/pdf", data: "QUJD".repeat(4000) };
    const media = estimateTokens([file]) - estimateTokens([]);
    expect(
      Math.abs(estimateTokens({ messages: [file] }) - estimateTokens({ messages: [] }) - media),
    ).toBeLessThanOrEqual(1);
  });

  it("excludes nested wire providerOptions in provider-opaque payloads, content tool outputs, and prompt cache breakpoints", () => {
    const blob = { unknownFutureProvider: { opaqueBlob: "Z".repeat(40_000) } };
    const opaquePayload = { id: "cmp_1", kind: "openai.compaction" };
    const opaqueMsg = (payload: Record<string, unknown>) => ({
      content: [{ payload, type: "provider-opaque" }],
      role: "assistant",
    });
    expect(
      estimateTokens([opaqueMsg({ ...opaquePayload, providerOptions: blob })]) -
        estimateTokens([opaqueMsg(opaquePayload)]),
    ).toBe(0);

    const toolMsg = (output: unknown) => ({
      content: [{ output, toolCallId: "c1", toolName: "lookup", type: "tool-result" }],
      role: "tool",
    });
    const baseContent = toolMsg({ type: "content", value: [{ text: "summary", type: "text" }] });
    const decoratedContent = toolMsg({
      providerOptions: blob,
      type: "content",
      value: [{ providerOptions: blob, text: "summary", type: "text" }],
    });
    expect(estimateTokens([decoratedContent]) - estimateTokens([baseContent])).toBe(0);

    const conversation: ModelMessage[] = [
      { content: "Summarize the deployment status.", role: "user" },
      { content: [{ text: "All services are healthy.", type: "text" }], role: "assistant" },
      baseContent as ModelMessage,
    ];
    expect(
      estimateTokens(applyConversationCacheControl(conversation, { ttl: "1h" })) -
        estimateTokens(conversation),
    ).toBe(0);

    const visibleJson = toolMsg({ type: "json", value: { providerOptions: blob } });
    expect(estimateTokens([visibleJson])).toBeGreaterThan(9_000);
  });
});
