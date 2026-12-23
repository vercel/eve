import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import {
  clipMiddleUtf16Safe,
  COMPACTION_PROMPT_ENVELOPE,
  createCompactionPrompt,
  sliceUtf16Safe,
  TRANSCRIPT_PAYLOAD_LIMIT,
} from "./checkpoint-prompt.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";

const createPromptRaw = (input: Omit<Parameters<typeof createCompactionPrompt>[0], "estimate">) =>
  createCompactionPrompt({ estimate: estimateTokens, ...input });

const createPrompt = (input: Omit<Parameters<typeof createCompactionPrompt>[0], "estimate">) => {
  const result = createPromptRaw(input);
  expect(result).toBeDefined();
  return result!;
};

describe("createCompactionPrompt", () => {
  it("preserves the previous checkpoint without applying transcript truncation", () => {
    const markerAfterTextLimit = "CRITICAL_STATE_AFTER_280_CHARACTERS";
    const previousCheckpoint = `${"completed work ".repeat(24)}${markerAfterTextLimit}`;

    const result = createPrompt({
      messages: [{ content: "New evidence", role: "user" }],
      previousCheckpoint,
    });

    expect(result!.system).toBe(COMPACTION_PROMPT_ENVELOPE.system);
    expect(result!.prompt).toContain(`<previous-checkpoint>\n${previousCheckpoint}`);
    expect(result!.prompt).toContain(markerAfterTextLimit);
  });

  it("instructs the summarizer to write a standalone replacement that preserves user rules verbatim and targets ~1,000 words", () => {
    const result = createPrompt({
      messages: [{ content: "R1: keep NOTES.md header exact.", role: "user" }],
      previousCheckpoint: "R0: earlier checkpoint",
    });

    expect(result).toBeDefined();
    expect(result!.prompt).not.toContain("Update the previous checkpoint");
    expect(result!.prompt).toMatch(/standalone/i);
    expect(result!.prompt).toMatch(/replaces the previous checkpoint/i);
    expect(result!.prompt).toMatch(/never.*refer back to an earlier checkpoint/i);
    expect(result!.prompt).toMatch(/user instructions, rules, and constraints verbatim/i);
    expect(result!.prompt).toMatch(/rewrite.*violation/i);
    expect(result!.prompt).toMatch(/about 1,000 words/i);
  });

  it.each([
    [
      "error-text",
      { type: "error-text" as const, value: "The notes service timed out." },
      "Tool list_notes errored The notes service timed out.",
    ],
    [
      "execution-denied",
      { reason: "User skipped approval.", type: "execution-denied" as const },
      'Tool list_notes errored {"reason":"User skipped approval.","type":"execution-denied"}',
    ],
  ])(
    "renders %s tool results accurately in the compaction transcript",
    (_kind, output, expected) => {
      const result = createPrompt({
        messages: [
          {
            content: [
              {
                input: { id: "T-1" },
                toolCallId: "imported_0",
                toolName: "list_notes",
                type: "tool-call",
              },
            ],
            role: "assistant",
          },
          {
            content: [
              {
                output,
                toolCallId: "imported_0",
                toolName: "list_notes",
                type: "tool-result",
              },
            ],
            role: "tool",
          },
        ],
        previousCheckpoint: undefined,
      });

      expect(result!.prompt).toContain(expected);
    },
  );

  it("passes tool payloads to the summarizer raw so it can judge what matters", () => {
    const messages: ModelMessage[] = [
      {
        content: [
          {
            input: { query: "debug" },
            toolCallId: "call-1",
            toolName: "search",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: {
              type: "json",
              value: ["alpha", "beta", "gamma", "delta"],
            },
            toolCallId: "call-1",
            toolName: "search",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const result = createPrompt({ messages, previousCheckpoint: undefined });

    expect(result.prompt).toContain("Conversation transcript:");
    expect(result.prompt).toContain("### assistant");
    expect(result.prompt).toContain('Called search with {"query":"debug"}');
    expect(result.prompt).toContain('"alpha"');
    expect(result.prompt).toContain('"delta"');
  });

  it("clips oversized tool payloads instead of reproducing them", () => {
    const big = "match line ".repeat(1_000);
    const messages: ModelMessage[] = [
      {
        content: [
          {
            output: { type: "json", value: { content: big } },
            toolCallId: "call-1",
            toolName: "grep",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const result = createPrompt({ messages, previousCheckpoint: undefined });

    expect(result.prompt).toContain("Tool grep returned");
    expect(result.prompt).toContain("match line");
    expect(result.prompt).not.toContain(big);
    expect(result.prompt).toContain("…");
  });

  it("keeps the end of an oversized tool result in the transcript", () => {
    const stdout = `${"✓ passing test\n".repeat(300)}FAIL src/auth.test.ts\nTest Files  1 failed`;
    const messages: ModelMessage[] = [
      {
        content: [
          {
            output: {
              type: "json",
              value: { stderr: "", stdout, exitCode: 1, status: "completed" },
            },
            toolCallId: "call-1",
            toolName: "bash",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const { prompt } = createPrompt({ messages, previousCheckpoint: undefined });

    expect(prompt).toContain("✓ passing test");
    expect(prompt).toContain("chars omitted");
    expect(prompt).toContain('Test Files 1 failed","exitCode":1,"status":"completed"}');
  });

  it.each([
    ["text", { type: "text", value: `${"✓ passing test\n".repeat(300)}FAIL src/auth.test.ts` }],
    [
      "content",
      {
        type: "content",
        value: [{ text: `${"✓ passing test\n".repeat(300)}FAIL src/auth.test.ts`, type: "text" }],
      },
    ],
  ])(
    "keeps the head and tail of an oversized %s tool output in the transcript",
    (_name, output) => {
      const messages = [
        {
          content: [{ output, toolCallId: "call-1", toolName: "bash", type: "tool-result" }],
          role: "tool",
        },
      ] as ModelMessage[];

      const { prompt } = createPrompt({ messages, previousCheckpoint: undefined });

      expect(prompt).toContain("Tool bash returned ✓ passing test");
      expect(prompt.split("chars omitted").length - 1).toBe(1);
      expect(prompt).toContain("✓ passing test FAIL src/auth.test.ts");
    },
  );

  it("stubs content-output file parts instead of reproducing base64", () => {
    const base64 = "iVBORw0KGgo".repeat(500);
    const messages: ModelMessage[] = [
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                { type: "text", text: "Rendered pixel for smoke-test:" },
                {
                  type: "file",
                  data: { type: "data", data: base64 },
                  filename: "pixel.png",
                  mediaType: "image/png",
                },
              ],
            },
            toolCallId: "call-1",
            toolName: "render_pixel",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const result = createPrompt({ messages, previousCheckpoint: undefined });

    expect(result.prompt).toContain(
      "Tool render_pixel returned Rendered pixel for smoke-test: " +
        "Attached file pixel.png (image/png)",
    );
    expect(result.prompt).not.toContain("iVBORw0KGgo");
  });

  it("stubs content-output file parts without filenames as attachments", () => {
    const messages: ModelMessage[] = [
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                { type: "file", data: { type: "data", data: "aGVsbG8=" }, mediaType: "image/jpeg" },
              ],
            },
            toolCallId: "call-1",
            toolName: "screenshot",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const result = createPrompt({ messages, previousCheckpoint: undefined });

    expect(result.prompt).toContain(
      "Tool screenshot returned Attached file attachment (image/jpeg)",
    );
    expect(result.prompt).not.toContain("aGVsbG8=");
  });

  it("renders conversational text verbatim regardless of length", () => {
    const taskTail = "CRITICAL_REQUIREMENT_AFTER_280_CHARACTERS";
    const task = `${"do the following work item. ".repeat(30)}${taskTail}`;

    const result = createPrompt({
      messages: [
        { content: task, role: "user" },
        { content: [{ text: task, type: "text" }], role: "assistant" },
      ],
      previousCheckpoint: undefined,
    });

    expect(result.prompt).toContain(taskTail);
    expect(result.prompt.split(taskTail)).toHaveLength(3);
  });

  it("degrades the oldest conversational text first under budget pressure", () => {
    const oldest = `${"oldest message padding. ".repeat(400)}OLDEST_TAIL_MARKER`;
    const newest = `${"newest message padding. ".repeat(400)}NEWEST_TAIL_MARKER`;

    const result = createPrompt({
      messages: [
        { content: oldest, role: "user" },
        { content: newest, role: "user" },
      ],
      transcriptBudgetTokens: 3_500,
      previousCheckpoint: undefined,
    });

    expect(result.prompt).not.toContain("OLDEST_TAIL_MARKER");
    expect(result.prompt).toContain("NEWEST_TAIL_MARKER");
  });

  it("does not split a UTF-16 surrogate pair when capping degraded conversational text", () => {
    const content = "x".repeat(1999) + "📥" + " tail ".repeat(400);
    const result = createPrompt({
      messages: [{ role: "user", content }],
      previousCheckpoint: undefined,
      transcriptBudgetTokens: 1_070,
    });

    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(result.prompt)).toBe(false);
    expect(result.prompt).toBe(result.prompt.toWellFormed());
    expect(result.prompt).toContain(`${"x".repeat(1999)}…`);
  });

  it("truncates entries proportionally to keep every exchange when shortening to 2,000 chars still exceeds transcriptBudgetTokens", () => {
    const messages: ModelMessage[] = Array.from({ length: 60 }, (_, index) => ({
      content: `Turn ${index}: ${"short message body ".repeat(40)}`,
      role: "user",
    }));

    const result = createPrompt({
      messages,
      previousCheckpoint: undefined,
      transcriptBudgetTokens: 2_000,
    });

    expect(result).toBeDefined();
    const tokens = estimateTokens([
      { content: result!.system, role: "system" },
      { content: result!.prompt, role: "user" },
    ]);
    expect(tokens).toBeLessThanOrEqual(2_000);
    expect(result!.prompt).toContain("Turn 0:");
    expect(result!.prompt).toContain("Turn 59:");
  });

  it("preserves every tool-call and tool-result pair when bounding entries under budget", () => {
    const messages: ModelMessage[] = Array.from({ length: 20 }, (_, index): ModelMessage[] => [
      {
        content: [
          {
            input: { query: `q-${index}-${"x".repeat(200)}` },
            toolCallId: `call-${index}`,
            toolName: "search",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "text", value: `result-${index}-${"y".repeat(400)}` },
            toolCallId: `call-${index}`,
            toolName: "search",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ]).flat();

    const result = createPrompt({
      messages,
      previousCheckpoint: undefined,
      transcriptBudgetTokens: 1_500,
    });

    expect(result).toBeDefined();
    const tokens = estimateTokens([
      { content: result!.system, role: "system" },
      { content: result!.prompt, role: "user" },
    ]);
    expect(tokens).toBeLessThanOrEqual(1_500);
    expect(result!.prompt).toContain("q-0-");
    expect(result!.prompt).toContain("result-0-");
    expect(result!.prompt).toContain("q-19-");
    expect(result!.prompt).toContain("result-19-");
    for (let i = 0; i < 20; i += 1) {
      const hasCall = result!.prompt.includes(`q-${i}-`);
      const hasResult = result!.prompt.includes(`result-${i}-`);
      expect(hasCall).toBe(true);
      expect(hasResult).toBe(true);
    }
  });

  it("truncates a single oversized exchange to fit instead of discarding it to an empty transcript", () => {
    const envelopeTokens = estimateTokens([
      { content: COMPACTION_PROMPT_ENVELOPE.system, role: "system" },
      { content: COMPACTION_PROMPT_ENVELOPE.prompt, role: "user" },
    ]);
    const tightBudget = envelopeTokens + 80;
    const result = createPrompt({
      messages: [{ content: `RULE_ALPHA: ${"detailed chunk context ".repeat(80)}`, role: "user" }],
      previousCheckpoint: undefined,
      transcriptBudgetTokens: tightBudget,
    });

    const tokens = estimateTokens([
      { content: result.system, role: "system" },
      { content: result.prompt, role: "user" },
    ]);
    expect(tokens).toBeLessThanOrEqual(tightBudget);
    expect(result.prompt).toContain("RULE_ALPHA:");
    expect(result.prompt).not.toContain("Conversation transcript:\n(empty)");
  });

  it("returns undefined instead of summarizing an empty transcript when non-empty messages cannot fit", () => {
    const envelopeTokens = estimateTokens([
      { content: COMPACTION_PROMPT_ENVELOPE.system, role: "system" },
      { content: COMPACTION_PROMPT_ENVELOPE.prompt, role: "user" },
    ]);
    const messages: ModelMessage[] = Array.from({ length: 120 }, (_, index) => ({
      content: `Turn ${index}: keep this constraint active`,
      role: "user",
    }));
    const result = createPromptRaw({
      messages,
      previousCheckpoint: undefined,
      transcriptBudgetTokens: envelopeTokens + 100,
    });

    expect(result).toBeUndefined();
  });

  it("returns undefined when even an empty transcript cannot fit transcriptBudgetTokens", () => {
    const result = createPromptRaw({
      messages: [{ content: "Hello", role: "user" }],
      previousCheckpoint: undefined,
      transcriptBudgetTokens: 100,
    });

    expect(result).toBeUndefined();
  });

  it("middle-truncates an oversized previousCheckpoint keeping head and tail within budget", () => {
    const previousCheckpoint = `HEAD_SENTINEL ${"archived notes ".repeat(40_000)} TAIL_SENTINEL`;
    const result = createPrompt({
      messages: [{ content: "OK", role: "user" }],
      previousCheckpoint,
      transcriptBudgetTokens: 92_500,
    });

    expect(result).toBeDefined();
    const tokens = estimateTokens([
      { content: result!.system, role: "system" },
      { content: result!.prompt, role: "user" },
    ]);
    expect(tokens).toBeLessThanOrEqual(92_500);
    expect(result!.prompt).toContain("HEAD_SENTINEL");
    expect(result!.prompt).toContain("TAIL_SENTINEL");
    expect(result!.prompt).toContain("chars omitted");
    expect(result!.prompt).toContain("OK");
  });
});

describe("sliceUtf16Safe", () => {
  it("steps back when the cut falls on a high surrogate", () => {
    const value = "x".repeat(1999) + "📥" + "y";
    expect(value.charCodeAt(1999)).toBe(0xd83d);
    expect(value.charCodeAt(2000)).toBe(0xdce5);

    const sliced = sliceUtf16Safe(value, TRANSCRIPT_PAYLOAD_LIMIT);
    expect(sliced).toBe("x".repeat(1999));
    expect(sliced).toBe(sliced.toWellFormed());
  });

  it("keeps a complete astral character that fits inside the limit", () => {
    const value = "x".repeat(1998) + "📥" + "yyyy";
    const sliced = sliceUtf16Safe(value, TRANSCRIPT_PAYLOAD_LIMIT);
    expect(sliced).toBe("x".repeat(1998) + "📥");
    expect(sliced).toBe(sliced.toWellFormed());
  });
});

describe("clipMiddleUtf16Safe", () => {
  it("returns values within the limit unchanged", () => {
    expect(clipMiddleUtf16Safe("short", TRANSCRIPT_PAYLOAD_LIMIT)).toBe("short");
  });

  it("keeps both ends and counts the omitted middle within the limit", () => {
    const value = `HEAD${"m".repeat(10_000)}TAIL`;
    const clipped = clipMiddleUtf16Safe(value, TRANSCRIPT_PAYLOAD_LIMIT);

    expect(clipped.length).toBeLessThanOrEqual(TRANSCRIPT_PAYLOAD_LIMIT);
    expect(clipped.startsWith("HEAD")).toBe(true);
    expect(clipped.endsWith("TAIL")).toBe(true);
    const omitted = Number(/\[(\d+) chars omitted\]/.exec(clipped)?.[1]);
    const marker = ` … [${omitted} chars omitted] … `;
    expect(clipped.length - marker.length + omitted).toBe(value.length);
  });

  it.each([0, 1])("never splits a surrogate pair at either cut (offset %s)", (offset) => {
    const value = "x".repeat(offset) + "📥".repeat(2_000);
    const clipped = clipMiddleUtf16Safe(value, TRANSCRIPT_PAYLOAD_LIMIT);

    expect(clipped.length).toBeLessThanOrEqual(TRANSCRIPT_PAYLOAD_LIMIT);
    expect(clipped).toBe(clipped.toWellFormed());
  });
});
