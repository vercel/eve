import type { ModelMessage } from "ai";
import { describe, expect, it, vi } from "vitest";

import {
  COMPACTION_PROMPT_ENVELOPE,
  COMPACTION_PROMPT_OVERHEAD_TOKENS,
} from "./checkpoint-prompt.js";
import {
  type CompactionBudget,
  compactMessages as compactWith,
  type CompactionStage,
  type CompactionSummarizer,
  extractPreviousCheckpoint,
} from "./default-engine.js";
import type { SkillLoadResultPart } from "#execution/catalog/skills.js";
import { anchorToTurn, createFrameworkUserMessage, createUserMessage } from "#harness/messages.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { encodeSandboxRef } from "#shared/attachments/sandbox-refs.js";
import { shouldCompact } from "#testing/compaction-trigger.js";
import type { CompactionConfig as HarnessCompactionConfig } from "#harness/types.js";

type CompactionConfig = HarnessCompactionConfig & {
  readonly lastStage?: CompactionStage;
  readonly nextStepRoom?: CompactionBudget["nextStepRoom"];
  readonly recentWindowSize: number;
  readonly target: number;
  readonly threshold: number;
};

const compactMessages = (
  messages: ModelMessage[],
  config: CompactionConfig,
  ...rest: [CompactionSummarizer, boolean?, boolean?]
) => {
  const budget: CompactionBudget = {
    estimate: estimateTokens,
    lastStage: config.lastStage,
    nextStepRoom: config.nextStepRoom,
    recentWindowSize: config.recentWindowSize,
    target: config.target,
    threshold: config.threshold,
  };
  return compactWith(messages, budget, ...rest);
};

const ENVELOPE_TOKENS = estimateTokens([
  { content: COMPACTION_PROMPT_ENVELOPE.system, role: "system" },
  createFrameworkUserMessage("context.compaction", COMPACTION_PROMPT_ENVELOPE.prompt),
] satisfies ModelMessage[]);
const TIGHT_THRESHOLD = Math.floor(ENVELOPE_TOKENS) + 200;
const OLD_BULK: ModelMessage[] = [
  { content: "background ".repeat(150), role: "user" },
  { content: "noted", role: "assistant" },
];
const ROOMY = 100_000;

const CHECKPOINT_MARKER = "Summary of our conversation so far:";

function user(text: string): ModelMessage {
  return { content: text, role: "user" };
}

function compactionMarker(text: string): ModelMessage {
  return createFrameworkUserMessage("context.compaction", text);
}

function assistant(text: string): ModelMessage {
  return { content: text, role: "assistant" };
}

function toolExchange(input: {
  readonly callId: string;
  readonly payloadChars: number;
  readonly prose?: string;
}): [ModelMessage, ModelMessage] {
  return [
    {
      content: [
        ...(input.prose === undefined ? [] : [{ text: input.prose, type: "text" as const }]),
        {
          input: { pattern: "todo" },
          toolCallId: input.callId,
          toolName: "grep",
          type: "tool-call" as const,
        },
      ],
      role: "assistant",
    },
    {
      content: [
        {
          output: { type: "json" as const, value: { content: "x".repeat(input.payloadChars) } },
          toolCallId: input.callId,
          toolName: "grep",
          type: "tool-result" as const,
        },
      ],
      role: "tool",
    },
  ];
}

function toolResultExchange(
  output:
    | { type: "json"; value: { content: string } }
    | { type: "text" | "error-text"; value: string },
): [ModelMessage, ModelMessage] {
  return [
    {
      content: [{ input: {}, toolCallId: "call-0", toolName: "grep", type: "tool-call" }],
      role: "assistant",
    },
    {
      content: [{ output, toolCallId: "call-0", toolName: "grep", type: "tool-result" }],
      role: "tool",
    },
  ];
}

function toolResultValue(message: ModelMessage | undefined): string {
  const part = Array.isArray(message?.content) ? message.content[0] : undefined;
  const output = part?.type === "tool-result" ? part.output : undefined;
  return output?.type === "text" || output?.type === "error-text" ? output.value : "";
}

function toolResultOutput(message: ModelMessage | undefined) {
  const part = Array.isArray(message?.content) ? message.content[0] : undefined;
  return part?.type === "tool-result" ? part.output : undefined;
}

function isCheckpointHead(messages: readonly ModelMessage[]): boolean {
  const [first] = messages;
  return typeof first?.content === "string" && first.content.startsWith(CHECKPOINT_MARKER);
}

function checkpointHead(text: string): ModelMessage[] {
  return [
    { ...compactionMarker(`${CHECKPOINT_MARKER}\n\n${text}`), summary: true } as ModelMessage,
  ];
}

function expectWellFormedCompaction(result: ModelMessage[], threshold: number): void {
  const seenCallIds = new Set<string>();
  for (const message of result) {
    if (typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "tool-call") seenCallIds.add(part.toolCallId);
      if (part.type === "tool-result") {
        expect(seenCallIds.has(part.toolCallId), "orphaned tool_result").toBe(true);
      }
    }
  }

  expect(result.at(-1)?.role, "history must not trail on assistant content").not.toBe("assistant");

  if (result.length > 2) {
    expect(estimateTokens(result)).toBeLessThanOrEqual(threshold);
  }
}

type TestCompactionConfig = Omit<CompactionConfig, "target"> & { readonly target?: number };

async function compactHistory(
  messages: ModelMessage[],
  testConfig: TestCompactionConfig,
  summarize: CompactionSummarizer,
  forceSummary?: boolean,
  resume?: boolean,
): Promise<ModelMessage[]> {
  const { messages: result } = await compactMessages(
    messages,
    {
      ...testConfig,
      target: testConfig.target ?? testConfig.threshold,
    },
    summarize,
    forceSummary,
    resume,
  );
  return result;
}

async function compact(
  messages: ModelMessage[],
  overrides: Partial<CompactionConfig> & { readonly summary?: string } = {},
): Promise<{
  result: ModelMessage[];
  stage: CompactionStage;
  summarizer: ReturnType<typeof summarizeWith>;
}> {
  const summarizer = summarizeWith(overrides.summary ?? "checkpoint text");

  const threshold = overrides.threshold ?? ROOMY;
  const compactionConfig: CompactionConfig = {
    lastKnownInputTokens: overrides.lastKnownInputTokens,
    lastKnownPromptMessageCount: overrides.lastKnownPromptMessageCount,
    lastStage: overrides.lastStage,
    recentWindowSize: overrides.recentWindowSize ?? 4,
    target: overrides.target ?? threshold,
    threshold,
  };
  const history =
    threshold === TIGHT_THRESHOLD && !isCheckpointHead(messages)
      ? [...OLD_BULK, ...messages]
      : messages;
  const { messages: result, stage } = await compactMessages(history, compactionConfig, summarizer);

  expectWellFormedCompaction(result, threshold);
  return { result, stage, summarizer };
}

function summarizeWith(summary: string) {
  return vi.fn(
    async (_prompt: { readonly messages: ModelMessage[]; readonly system: string }) => summary,
  );
}

function summarizerTranscript(summarizer: ReturnType<typeof summarizeWith>): string {
  return String(summarizer.mock.calls[0]?.[0]?.messages?.[0]?.content);
}

async function compactWithToolInTail(exchange: readonly ModelMessage[]) {
  const { result, summarizer } = await compact(
    [
      user("earlier context"),
      assistant("noted"),
      user("investigate"),
      ...exchange,
      user("what did you find?"),
    ],
    { recentWindowSize: 4 },
  );
  expect(summarizer).toHaveBeenCalledOnce();
  return { result, tool: result.find((message) => message.role === "tool") };
}

describe("extractPreviousCheckpoint", () => {
  it("strips a leading checkpoint marker from a summary:true message on re-compaction", () => {
    const summaryText = "Alice asked for the report.";
    const { conversation, previousCheckpoint } = extractPreviousCheckpoint([
      ...checkpointHead(summaryText),
      user("Continue."),
    ]);
    expect(previousCheckpoint).toBe(summaryText);
    expect(conversation).toEqual([user("Continue.")]);
  });
});

describe("compactMessages: summarizing a history over the trigger", () => {
  it("summarizes the older region, large tool results included, in one call", async () => {
    const messages = [
      user("investigate the bug"),
      ...toolExchange({ callId: "call-0", payloadChars: 4_000 }),
      assistant("found it"),
      user("fix it"),
      assistant("fixed"),
      user("what now?"),
    ];
    const threshold = Math.floor(estimateTokens(messages));
    expect(shouldCompact(messages, { threshold: threshold - 1 })).toBe(true);

    const { result, stage, summarizer } = await compact(messages, {
      recentWindowSize: 2,
      threshold,
    });

    expect(summarizer).toHaveBeenCalledOnce();
    expect(stage).toBe("tail");
    expect(result).toEqual([
      ...checkpointHead("checkpoint text"),
      assistant("fixed"),
      user("what now?"),
    ]);
    expect(result.some((message) => message.role === "tool")).toBe(false);
    expect(JSON.stringify(result)).not.toContain("x".repeat(2_001));
    const transcript = summarizerTranscript(summarizer);
    expect(transcript).toContain("Truncated by eve");
    expect(transcript).not.toContain("x".repeat(2_001));
  });
});

describe("compactMessages: target", () => {
  const summary = "checkpoint text";
  const tail = [
    user("question"),
    ...toolExchange({ callId: "call-1", payloadChars: 400 }),
    user("go on"),
  ];
  const history = [user("old notes ".repeat(500)), assistant("ok"), ...tail];
  const verbatim = [...checkpointHead(summary), ...tail];
  const textTail = [...checkpointHead(summary), user("question"), user("go on")];

  it("judges the tail against the target in the estimate's own units", async () => {
    const atTarget = estimateTokens(verbatim);
    const run = (target: number) =>
      compactMessages(
        history,
        { recentWindowSize: 4, target, threshold: ROOMY },
        summarizeWith(summary),
      );

    await expect(run(atTarget)).resolves.toEqual({ messages: verbatim, stage: "tail" });
    await expect(run(atTarget - 1)).resolves.toEqual({
      messages: textTail,
      stage: "text-tail",
    });
  });

  it("starts at the text-only tail after a compaction that ended at the verbatim tail", async () => {
    const { result, stage } = await compact(history, { lastStage: "tail", recentWindowSize: 4 });

    expect(stage).toBe("text-tail");
    expect(result).toEqual(textTail);
    expect(result.some((message) => message.role === "tool")).toBe(false);
  });

  it.each(["text-tail", "summary-only"] as const)(
    "starts at the summary alone after a compaction that ended at %s",
    async (lastStage) => {
      const { result, stage } = await compact(history, { lastStage, recentWindowSize: 4 });

      expect(stage).toBe("summary-only");
      expect(result).toEqual([...checkpointHead(summary), user("go on")]);
    },
  );

  describe("keeps what the tail drops in the summary", () => {
    const marker = "UNIQUE_LATEST_TEST_FAILURE";
    const failing: ModelMessage[] = [
      user("run the tests"),
      {
        content: [
          {
            input: { command: "pnpm test" },
            toolCallId: "call-t",
            toolName: "bash",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "text", value: `${marker} ${"x".repeat(1_600)}` },
            toolCallId: "call-t",
            toolName: "bash",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
      user("what failed?"),
    ];
    const longHistory = [user("old notes ".repeat(40_000)), assistant("ok"), ...failing];

    it("when the target drops the tail's tool results", async () => {
      const { result, stage, summarizer } = await compact(longHistory, {
        recentWindowSize: 4,
        summary: "s".repeat(600),
        target: 500,
        threshold: 80_500,
      });

      expect(stage).toBe("text-tail");
      expect(JSON.stringify(result)).not.toContain(marker);
      expect(summarizer).toHaveBeenCalledTimes(1);
      expect(summarizerTranscript(summarizer)).toContain(marker);
    });

    it("when a skipped stage drops the tail", async () => {
      const { result, stage, summarizer } = await compact(longHistory, {
        lastStage: "text-tail",
        recentWindowSize: 4,
        threshold: 80_500,
      });

      expect(stage).toBe("summary-only");
      expect(JSON.stringify(result)).not.toContain(marker);
      expect(summarizer).toHaveBeenCalledTimes(1);
      expect(summarizerTranscript(summarizer)).toContain(marker);
      expect(summarizerTranscript(summarizer)).toContain("run the tests");
    });
  });
});

describe("compactMessages: capped tool results", () => {
  it("caps an oversized tool result in the kept tail in place", async () => {
    const [call, resultMsg] = toolExchange({
      callId: "call-0",
      payloadChars: 4_000,
      prose: "Searching first.",
    });

    const { result, tool } = await compactWithToolInTail([call, resultMsg]);

    expect(result).toContain(call);
    expect(result.indexOf(call) + 1).toBe(result.indexOf(tool!));
    const output = toolResultOutput(tool);
    const value =
      typeof output === "object" && output !== null && "value" in output
        ? String(output.value)
        : "";
    expect(value).toContain("Truncated by eve");
    expect(value).toContain("xxx");
    expect(value.length).toBeLessThan(2_400);
    expect(result.at(-1)).toEqual(user("what did you find?"));
  });

  it("preserves the loaded skill revision when capping its result", async () => {
    const size = 4_000;
    const part: SkillLoadResultPart = {
      output: { type: "text", value: "x".repeat(size) },
      skillLoad: { identity: "skills/release.md", revision: "v1", scope: "application:root" },
      toolCallId: "call-0",
      toolName: "eve__skill",
      type: "tool-result",
    };
    const { tool } = await compactWithToolInTail([
      {
        content: [
          {
            input: { name: "release" },
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      { content: [part], role: "tool" },
    ]);

    expect(toolResultValue(tool).length).toBeLessThan(size);
    expect(tool?.content[0]).toHaveProperty("skillLoad", part.skillLoad);
  });

  it("does not split a UTF-16 surrogate pair at either cut when capping tool results", async () => {
    for (const offset of [0, 1]) {
      const content = `${"x".repeat(offset)}${"📥".repeat(2_000)}`;
      const { tool } = await compactWithToolInTail(
        toolResultExchange({ type: "json", value: { content } }),
      );
      const value = toolResultValue(tool);
      expect(value.startsWith("[Truncated by eve")).toBe(true);
      expect(value.length).toBeLessThanOrEqual(2_000);
      expect(value).toBe(value.toWellFormed());
      expect(value).toContain("chars omitted");
      expect(value.endsWith('📥"}}')).toBe(true);
    }
  });

  it("keeps the failure and exit code of a large bash result when capping", async () => {
    const stdout = `${"✓ passing test\n".repeat(300)}FAIL src/auth.test.ts\nTest Files  1 failed`;
    const call: ModelMessage = {
      content: [{ input: {}, toolCallId: "call-0", toolName: "bash", type: "tool-call" }],
      role: "assistant",
    };
    const resultMsg: ModelMessage = {
      content: [
        {
          output: {
            type: "json",
            value: { stderr: "", stdout, truncated: false, exitCode: 1, status: "completed" },
          },
          toolCallId: "call-0",
          toolName: "bash",
          type: "tool-result",
        },
      ],
      role: "tool",
    };

    const { tool } = await compactWithToolInTail([call, resultMsg]);

    const value = toolResultValue(tool);
    expect(value.startsWith("[Truncated by eve")).toBe(true);
    expect(value).toContain("✓ passing test");
    expect(value).toContain("chars omitted");
    expect(value).toContain(String.raw`FAIL src/auth.test.ts\nTest Files  1 failed`);
    expect(value).toContain('"exitCode":1,"status":"completed"}');
  });

  it("keeps a large failed bash result a plain-text failure when capping", async () => {
    const value = `${"✓ passing test\n".repeat(300)}FAIL src/auth.test.ts\n\n[exit code: 1]`;

    const { tool } = await compactWithToolInTail(toolResultExchange({ type: "error-text", value }));

    expect(toolResultOutput(tool)?.type).toBe("error-text");
    const capped = toolResultValue(tool);
    expect(capped.startsWith("[Truncated by eve")).toBe(true);
    expect(capped.endsWith("FAIL src/auth.test.ts\n\n[exit code: 1]")).toBe(true);
  });

  it.each([
    ["plain JSON", { type: "json" as const, value: { content: "x".repeat(4_000) } }],
    ["escape-heavy JSON", { type: "json" as const, value: { content: 'a"b\\c\n\t'.repeat(800) } }],
    ["astral characters", { type: "json" as const, value: { content: "📥".repeat(2_000) } }],
    ["text", { type: "text" as const, value: `line "one"\n${"y".repeat(4_000)}` }],
  ])("returns a capped %s result unchanged on every later compaction", async (_name, output) => {
    const { result: first, tool: capped } = await compactWithToolInTail(toolResultExchange(output));
    const cappedValue = toolResultValue(capped);
    expect(cappedValue.startsWith("[Truncated by eve")).toBe(true);
    expect(cappedValue.length).toBeLessThanOrEqual(2_000);

    let history = first;
    for (let round = 0; round < 3; round += 1) {
      const { result, summarizer } = await compact(
        [...history.slice(0, 2), user(`round ${round}`), ...history.slice(2)],
        { recentWindowSize: 10 },
      );
      expect(summarizer).toHaveBeenCalledOnce();
      expect(result.find((message) => message.role === "tool")).toBe(capped);
      history = result;
    }
  });

  it.each([
    ["plain JSON", { content: `KEPT-HEAD-7781${"z".repeat(4_000)}KEPT-TAIL-7781` }],
    [
      "escape-heavy JSON",
      { content: `KEPT-HEAD-7781${"z".repeat(4_000)}${'q"\\'.repeat(300)}KEPT-TAIL-7781` },
    ],
  ])(
    "keeps the whole capped %s content when a later compaction summarizes",
    async (_name, value) => {
      const { result: first, tool } = await compactWithToolInTail(
        toolResultExchange({ type: "json", value }),
      );
      const cappedValue = toolResultValue(tool);
      expect(cappedValue).toContain("KEPT-HEAD-7781");
      expect(cappedValue.split("chars omitted").length - 1).toBe(1);
      expect(cappedValue.endsWith('KEPT-TAIL-7781"}}')).toBe(true);

      const summarize = summarizeWith("forced checkpoint");
      await compactHistory(first, { recentWindowSize: 1, threshold: ROOMY }, summarize, true);

      const transcript = summarizerTranscript(summarize);
      expect(transcript).toContain(cappedValue.replace(/\s+/g, " ").trim());
      expect(transcript.split("Truncated by eve").length - 1).toBe(1);
    },
  );

  it("stubs content-output file parts instead of truncating into their payloads", async () => {
    const base64 = "iVBORw0KGgo".repeat(500);
    const exchange: ModelMessage[] = [
      {
        content: [{ input: {}, toolCallId: "call-0", toolName: "render_chart", type: "tool-call" }],
        role: "assistant",
      },
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                { text: "Chart summary: revenue up.", type: "text" },
                {
                  data: { data: base64, type: "data" },
                  filename: "chart.png",
                  mediaType: "image/png",
                  type: "file",
                },
              ],
            },
            toolCallId: "call-0",
            toolName: "render_chart",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const { tool } = await compactWithToolInTail(exchange);

    expect(toolResultOutput(tool)).toEqual({
      type: "content",
      value: [
        { text: "Chart summary: revenue up.", type: "text" },
        { text: "Attached file chart.png (image/png)", type: "text" },
      ],
    });
  });

  it("stubs a staged tool file with its sandbox path so the agent can reopen it", async () => {
    const path = "/workspace/.eve/attachments/0123456789abcdef/chart.png";
    const exchange: ModelMessage[] = [
      {
        content: [{ input: {}, toolCallId: "call-0", toolName: "render_chart", type: "tool-call" }],
        role: "assistant",
      },
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                {
                  data: {
                    type: "url",
                    url: encodeSandboxRef({ mediaType: "image/png", path, size: 4096 }),
                  },
                  filename: "chart.png",
                  mediaType: "image/png",
                  type: "file",
                },
                { text: "x".repeat(800), type: "text" },
              ],
            },
            toolCallId: "call-0",
            toolName: "render_chart",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const { tool } = await compactWithToolInTail(exchange);

    expect(toolResultOutput(tool)).toMatchObject({
      type: "content",
      value: [{ text: `Attached file ${path} (image/png)`, type: "text" }, { type: "text" }],
    });
  });

  it("falls back to the annotated text cap when a content output is oversized after stubbing", async () => {
    const longText = "finding line ".repeat(500);
    const exchange: ModelMessage[] = [
      {
        content: [{ input: {}, toolCallId: "call-0", toolName: "render_chart", type: "tool-call" }],
        role: "assistant",
      },
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                { text: longText, type: "text" },
                {
                  data: { data: "iVBORw0KGgo".repeat(500), type: "data" },
                  mediaType: "image/png",
                  type: "file",
                },
              ],
            },
            toolCallId: "call-0",
            toolName: "render_chart",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const { tool } = await compactWithToolInTail(exchange);

    const value = toolResultValue(tool);
    expect(value).toContain("Truncated by eve");
    expect(value).toContain("finding line");
    expect(value).not.toContain("iVBORw0KGgo");
  });

  it("keeps the recent tail verbatim, tool results included", async () => {
    const [olderCall, olderResult] = toolExchange({ callId: "call-0", payloadChars: 4_000 });
    const [recentCall, recentResult] = toolExchange({ callId: "call-1", payloadChars: 50 });
    const messages = [
      user("older question"),
      olderCall,
      olderResult,
      user("do the thing"),
      recentCall,
      recentResult,
    ];

    const { result, stage, summarizer } = await compact(messages, { recentWindowSize: 3 });

    expect(summarizer).toHaveBeenCalledOnce();
    expect(stage).toBe("tail");
    expect(result.slice(-2)).toEqual([recentCall, recentResult]);
  });

  it("summarizes a tool result with its call when the window would split them", async () => {
    const [call, resultMsg] = toolExchange({ callId: "call-1", payloadChars: 40 });
    const messages = [user("old context"), call, resultMsg, user("next question")];

    const { result, summarizer } = await compact(messages, { recentWindowSize: 2 });

    expect(summarizer).toHaveBeenCalledOnce();
    expect(result).not.toContainEqual(call);
    expect(result).not.toContainEqual(resultMsg);
  });

  it("summarizes even when capping the older tool results alone would fit", async () => {
    const [olderCall, olderResult] = toolExchange({ callId: "call-0", payloadChars: 200_000 });
    const messages = [user("read the log"), olderCall, olderResult, user("now fix it")];

    const { result, summarizer } = await compact(messages, { recentWindowSize: 1 });

    expect(summarizer).toHaveBeenCalledOnce();
    expect(result[0]).toEqual(checkpointHead("checkpoint text")[0]);
    expect(result).not.toContainEqual(olderCall);
  });
});

describe("compactMessages: forced summary", () => {
  it("summarizes the full conversation even when it is already under the threshold", async () => {
    const summarize = summarizeWith("forced checkpoint");
    const messages = [user("old message"), assistant("old reply")];

    const result = await compactHistory(
      messages,
      { recentWindowSize: 10, threshold: ROOMY },
      summarize,
      true,
    );

    expect(summarize).toHaveBeenCalledOnce();
    expect(result).toContainEqual(checkpointHead("forced checkpoint")[0]);
  });

  it("replays nothing between turns, where every request already has its answer", async () => {
    const messages = [
      user("old notes ".repeat(400)),
      assistant("Noted."),
      user("Did QA pass?"),
      assistant("QA passed."),
    ];

    const between = await compactHistory(
      messages,
      { recentWindowSize: 1, threshold: ROOMY },
      summarizeWith("checkpoint"),
      true,
      false,
    );
    const during = await compactHistory(
      messages,
      { recentWindowSize: 1, threshold: ROOMY },
      summarizeWith("checkpoint"),
      true,
    );

    expect(between.at(-1)).toEqual(assistant("QA passed."));
    expect(during.at(-1)).toEqual(user("Did QA pass?"));
  });
});

describe("compactMessages: deferred provider tool results", () => {
  const searchRun: ModelMessage[] = [
    user("Run date and search for the Node LTS."),
    {
      content: [
        {
          input: { query: "node lts" },
          providerExecuted: true,
          toolCallId: "srvtoolu_1",
          toolName: "web_search",
          type: "tool-call",
        },
        { input: { command: "date" }, toolCallId: "toolu_1", toolName: "bash", type: "tool-call" },
      ],
      role: "assistant",
    },
    {
      content: [
        {
          output: { type: "text", value: "Thu Jan  1 00:00:00 UTC 1970" },
          toolCallId: "toolu_1",
          toolName: "bash",
          type: "tool-result",
        },
      ],
      role: "tool",
    },
  ];
  const searchAnswer: ModelMessage = {
    content: [
      {
        output: { type: "json", value: [] },
        toolCallId: "srvtoolu_1",
        toolName: "web_search",
        type: "tool-result",
      },
      { text: "Node 26 is LTS.", type: "text" },
    ],
    role: "assistant",
  };

  it("keeps the deferred result with its call", async () => {
    await compact(
      [
        ...searchRun,
        searchAnswer,
        user("And npm?"),
        assistant("npm 11."),
        user("Thanks."),
        assistant("Anytime."),
      ],
      { recentWindowSize: 5, threshold: TIGHT_THRESHOLD },
    );
  });

  it("ends on the local result while the search waits", async () => {
    const { result } = await compact(searchRun, {
      recentWindowSize: 2,
      threshold: TIGHT_THRESHOLD,
    });

    expect(result.at(-1)).toEqual(searchRun.at(-1));
  });
});

describe("compactMessages: summarization fallback", () => {
  it("summarizes when capping cannot free enough space", async () => {
    const messages = [user("old context to fold away"), assistant("old reply"), user("continue")];

    const { result, summarizer } = await compact(messages, {
      recentWindowSize: 1,
      summary: "Distilled story",
      threshold: TIGHT_THRESHOLD,
    });

    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(summarizer.mock.calls[0]?.[0]?.messages?.[0]?.content).toContain(
      "old context to fold away",
    );
    expect(result[0]).toEqual(checkpointHead("Distilled story")[0]);
    expect(result.some((m) => m.content === "old context to fold away")).toBe(false);
  });

  it("feeds the previous checkpoint to the summarizer untruncated and replaces it", async () => {
    const markerPast280 = "CRITICAL_STATE_AFTER_280_CHARACTERS";
    const previousCheckpoint = `${"completed work ".repeat(24)}${markerPast280}`;
    const messages = [
      ...checkpointHead(previousCheckpoint),
      user(`new evidence ${"findings ".repeat(60)}`),
      assistant("latest response"),
    ];

    const { result, summarizer } = await compact(messages, {
      summary: "Updated checkpoint",
      threshold: TIGHT_THRESHOLD,
    });

    expect(summarizer.mock.calls[0]?.[0]?.messages?.[0]?.content).toContain(previousCheckpoint);
    expect(summarizer.mock.calls[0]?.[0]?.messages?.[0]?.content).toContain(markerPast280);
    expect(result.filter((m) => m.content === previousCheckpoint)).toHaveLength(0);
    expect(
      result.filter((m) => m.content === checkpointHead("Updated checkpoint")[0]?.content),
    ).toHaveLength(1);
  });

  it("keeps the recent window verbatim after summarizing when it fits", async () => {
    const oldProse = user("investigation notes ".repeat(2_000));
    const [recentCall, recentResult] = toolExchange({ callId: "call-1", payloadChars: 100 });
    const messages = [oldProse, assistant("done reading"), recentCall, recentResult];

    const { result, summarizer } = await compact(messages, {
      recentWindowSize: 2,
      threshold: 5_000,
    });

    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(result.slice(1, 3)).toEqual([recentCall, recentResult]);
  });

  it("replays a folded-away task when recent tool results survive", async () => {
    const task = user("Keep the original request and its final task sentinel.");
    const [call, resultMsg] = toolExchange({ callId: "call-1", payloadChars: 100 });
    const { result, summarizer } = await compact(
      [task, ...toolExchange({ callId: "call-0", payloadChars: 16_000 }), call, resultMsg],
      { recentWindowSize: 2, threshold: 2_048 },
    );

    expect(summarizer).toHaveBeenCalled();
    expect(result).toContainEqual(call);
    expect(result).toContainEqual(resultMsg);
    expect(result.at(-1)).toEqual(task);
  });

  it("makes room for the original task before keeping a large tool-result tail", async () => {
    const task = user("Keep these requirements. ".repeat(25));
    const [call, resultMsg] = toolExchange({ callId: "call-1", payloadChars: 600 });
    const summary = "s".repeat(2_800);
    const head = checkpointHead(summary);
    const threshold =
      Math.floor(
        (estimateTokens([...head, task]) + estimateTokens([...head, call, resultMsg, task])) / 2,
      ) + ENVELOPE_TOKENS;
    const { result } = await compact(
      [task, ...toolExchange({ callId: "call-0", payloadChars: 16_000 }), call, resultMsg],
      {
        recentWindowSize: 2,
        summary,
        threshold,
      },
    );

    expect(result.at(-1)).toEqual(task);
    expect(estimateTokens(result)).toBeLessThanOrEqual(threshold);
  });

  it("strips tool activity from the tail when verbatim does not fit but text does", async () => {
    const oldProse = user("investigation notes ".repeat(2_000));
    const [recentCall, recentResult] = toolExchange({
      callId: "call-1",
      payloadChars: 1_400,
      prose: "Running the tool.",
    });
    const tail = [user("do the thing"), recentCall, recentResult, user("continue")];
    const messages = [oldProse, ...tail];

    const summary = "s".repeat(2_400);
    const summaryHead = [compactionMarker(CHECKPOINT_MARKER), assistant(summary)];
    const verbatimSize = estimateTokens([...summaryHead, ...tail]);
    const strippedSize = estimateTokens([
      ...summaryHead,
      user("do the thing"),
      assistant("Running the tool."),
      user("continue"),
    ]);
    const threshold = Math.floor(verbatimSize) - 50;
    expect(strippedSize).toBeLessThan(threshold);
    expect(verbatimSize).toBeGreaterThan(threshold);
    expect(estimateTokens(tail)).toBeLessThanOrEqual(threshold / 2);

    const { result, summarizer } = await compact(messages, {
      recentWindowSize: 4,
      summary,
      threshold,
    });

    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(result).toContainEqual(user("do the thing"));
    expect(result).toContainEqual(assistant("Running the tool."));
    expect(result).toContainEqual(user("continue"));
    expect(result.some((m) => m.role === "tool")).toBe(false);
  });

  it("folds everything into the summary when even the stripped tail cannot fit", async () => {
    const [call, resultMsg] = toolExchange({ callId: "call-1", payloadChars: 3_000 });
    const messages = [user("Find the relevant rows."), call, resultMsg];

    const { result } = await compact(messages, {
      recentWindowSize: 10,
      summary: "Summary of the large SQL result",
      threshold: TIGHT_THRESHOLD,
    });

    expect(result).toEqual([
      checkpointHead("Summary of the large SQL result")[0],
      user("Find the relevant rows."),
    ]);
  });

  it("replays the folded-away user prompt when the tail would trail on assistant content", async () => {
    const messages = [
      user("please fix the flaky test"),
      assistant("working on it ".repeat(200)),
      assistant("still going"),
    ];

    const { result } = await compact(messages, {
      recentWindowSize: 1,
      threshold: TIGHT_THRESHOLD,
    });

    expect(result.at(-1)).toEqual(user("please fix the flaky test"));
  });

  it("falls back to a framework continuation when the real user prompt survives in the tail", async () => {
    const messages = [user("old context"), user("latest question"), assistant("answering")];

    const { result } = await compact(messages, {
      recentWindowSize: 2,
      threshold: TIGHT_THRESHOLD,
    });

    expect(result.at(-1)).toEqual(
      createFrameworkUserMessage("execution.continuation", "Continue."),
    );
    expect(result.filter((m) => m.content === "latest question")).toHaveLength(1);
  });

  it("does not append any resumption when the tail already ends on a user turn", async () => {
    const messages = [user("old"), assistant("old reply"), user("latest question")];

    const { result } = await compact(messages, {
      recentWindowSize: 1,
      threshold: TIGHT_THRESHOLD,
    });

    expect(result.at(-1)).toEqual(user("latest question"));
    expect(result.filter((m) => m.content === "Continue.")).toHaveLength(0);
  });
});

describe("compactMessages: fixed kept-tail budget", () => {
  const THRESHOLD = 10_000;
  const BUDGET = THRESHOLD / 2;

  function bigTaskText(): string {
    return "task context line. ".repeat(1_370);
  }

  function config(history: readonly ModelMessage[], threshold = THRESHOLD): CompactionConfig {
    return {
      lastKnownInputTokens: Math.round(estimateTokens(history)),
      lastKnownPromptMessageCount: history.length,
      recentWindowSize: 4,
      target: threshold,
      threshold,
    };
  }

  it("keeps the start and end of an oversized request and says the middle was cut", async () => {
    const summarizer = summarizeWith("checkpoint text");
    const history: ModelMessage[] = [
      user("INSTRUCTION FIRST. " + bigTaskText().repeat(2) + "FINAL SENTINEL"),
      ...toolExchange({ callId: "call-0", payloadChars: 50 }),
    ];

    const result = await compactHistory(history, config(history), summarizer);

    const kept = result.filter((message) => message.role === "user" && !isCheckpoint(message));
    expect(kept).toHaveLength(1);
    const content = String(kept[0]?.content);
    expect(content).toContain("FINAL SENTINEL");
    expect(content).toMatch(
      /^INSTRUCTION FIRST\. [\s\S]*\[eve: \d+ characters from the middle of this message were cut/,
    );
    expect(estimateTokens(kept)).toBeLessThanOrEqual(BUDGET);
    expect(summarizer).toHaveBeenCalledOnce();
  });

  it("leaves a request that fits the budget untouched", async () => {
    const task = user("Keep these requirements. ".repeat(40));
    const history: ModelMessage[] = [
      user("old notes ".repeat(4_000)),
      task,
      ...toolExchange({ callId: "call-0", payloadChars: 50 }),
    ];

    const result = await compactHistory(history, config(history), summarizeWith("s"));

    expect(result).toContainEqual(task);
  });

  it("keeps the start and end of a request and sends the cut middle to the summarizer", async () => {
    const summarizer = summarizeWith("checkpoint text");
    const task = user(
      `START SENTINEL${"a".repeat(8_000)}MIDDLE MARKER${"b".repeat(26_000)}END SENTINEL`,
    );
    const history: ModelMessage[] = [task, ...toolExchange({ callId: "call-0", payloadChars: 50 })];

    const result = await compactHistory(history, config(history), summarizer);

    const prompt = String(summarizer.mock.calls[0]?.[0]?.messages?.[0]?.content);
    expect(prompt).toContain("MIDDLE MARKER");
    expect(prompt).not.toContain("START SENTINEL");
    expect(prompt).not.toContain("END SENTINEL");
    expect(JSON.stringify(result)).toContain("START SENTINEL");
    expect(JSON.stringify(result)).toContain("END SENTINEL");
    expect(JSON.stringify(result)).not.toContain("MIDDLE MARKER");
  });

  it("gives the summarizer as much of an oversized head as the budget holds", async () => {
    const summarizer = summarizeWith("checkpoint text");
    const task = user(`${"a ".repeat(5_000)}EARLY MARKER ${"b ".repeat(40_000)}END SENTINEL`);
    const history: ModelMessage[] = [task, ...toolExchange({ callId: "call-0", payloadChars: 50 })];

    await compactHistory(history, config(history), summarizer);

    const prompt = String(summarizer.mock.calls[0]?.[0]?.messages?.[0]?.content);
    expect(prompt).toContain("EARLY MARKER");
    expect(prompt).not.toContain("END SENTINEL");
  });

  it("never splits a surrogate pair at either edge of the cut", async () => {
    const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    for (const before of ["", "a", "ab"]) {
      for (const after of ["", "a", "ab"]) {
        const summarizer = summarizeWith("checkpoint text");
        const history: ModelMessage[] = [
          user(`${before}${"\u{1F600}".repeat(20_000)}${after}`),
          ...toolExchange({ callId: "call-0", payloadChars: 50 }),
        ];

        const result = await compactHistory(history, config(history), summarizer);

        const replayed = result.flatMap((message) =>
          typeof message.content === "string"
            ? [message.content]
            : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
        );
        expect(replayed.some((text) => lone.test(text))).toBe(false);
        expect(lone.test(String(summarizer.mock.calls[0]?.[0]?.messages?.[0]?.content))).toBe(
          false,
        );
      }
    }
  });

  it("cuts the text part of a request that carries an attachment", async () => {
    const file = {
      data: new URL("https://example.com/spec.pdf"),
      mediaType: "application/pdf",
      type: "file" as const,
    };
    const task: ModelMessage = {
      content: [{ text: `${bigTaskText().repeat(2)}FINAL SENTINEL`, type: "text" }, file],
      role: "user",
    };
    const history: ModelMessage[] = [task, ...toolExchange({ callId: "call-0", payloadChars: 50 })];

    const result = await compactHistory(history, config(history), summarizeWith("checkpoint text"));

    const kept = result.find(
      (message) => message.role === "user" && Array.isArray(message.content),
    );
    const parts = Array.isArray(kept?.content) ? kept.content : [];
    expect(parts.find((part) => part.type === "text")).toMatchObject({
      text: expect.stringContaining("FINAL SENTINEL"),
    });
    expect(parts).toContainEqual(file);
  });

  it("cuts across every text part of a request", async () => {
    const task: ModelMessage = {
      content: [
        { text: bigTaskText().repeat(2), type: "text" },
        { text: `${bigTaskText()}FINAL SENTINEL`, type: "text" },
      ],
      role: "user",
    };
    const history: ModelMessage[] = [task, ...toolExchange({ callId: "call-0", payloadChars: 50 })];

    const result = await compactHistory(history, config(history), summarizeWith("checkpoint text"));

    const kept = result.find(
      (message) => message.role === "user" && Array.isArray(message.content),
    );
    const texts = (Array.isArray(kept?.content) ? kept.content : []).flatMap((part) =>
      part.type === "text" ? [part.text] : [],
    );
    expect(texts[0]).toContain("were cut during context compaction");
    expect(texts.join("")).toContain("FINAL SENTINEL");
  });

  it("keeps the start, the end and the file of a request with several text parts", async () => {
    const summarizer = summarizeWith("checkpoint text");
    const file = {
      data: new URL("https://example.com/spec.pdf"),
      mediaType: "application/pdf",
      type: "file" as const,
    };
    const task: ModelMessage = {
      content: [
        { text: "INSTRUCTION FIRST. ", type: "text" },
        { text: `${"a ".repeat(3_000)}MIDDLE MARKER ${bigTaskText().repeat(2)}`, type: "text" },
        file,
        { text: "CLOSING LINE", type: "text" },
      ],
      role: "user",
    };
    const history: ModelMessage[] = [task, ...toolExchange({ callId: "call-0", payloadChars: 50 })];

    const result = await compactHistory(history, config(history), summarizer);

    const kept = result.find(
      (message) => message.role === "user" && Array.isArray(message.content),
    );
    const parts = Array.isArray(kept?.content) ? kept.content : [];
    const texts = parts.flatMap((part) => (part.type === "text" ? [part.text] : []));
    expect(texts[0]).toMatch(/^INSTRUCTION FIRST\. /);
    expect(texts.join("")).toContain("CLOSING LINE");
    expect(texts.join("")).not.toContain("MIDDLE MARKER");
    expect(parts).toContainEqual(file);
    expect(String(summarizer.mock.calls[0]?.[0]?.messages?.[0]?.content)).toContain(
      "MIDDLE MARKER",
    );
  });

  it("sends all of a request's text to the summarizer when none of it fits beside its file", async () => {
    const summarizer = summarizeWith("checkpoint text");
    const file = {
      data: "A".repeat(24_000),
      mediaType: "application/pdf",
      type: "file" as const,
    };
    const task: ModelMessage = {
      content: [{ text: `START SENTINEL ${bigTaskText()}END SENTINEL`, type: "text" }, file],
      role: "user",
    };
    const history: ModelMessage[] = [task, ...toolExchange({ callId: "call-0", payloadChars: 50 })];

    const result = await compactHistory(history, config(history), summarizer);

    const kept = result.find(
      (message) => message.role === "user" && Array.isArray(message.content),
    );
    const texts = (Array.isArray(kept?.content) ? kept.content : []).flatMap((part) =>
      part.type === "text" ? [part.text] : [],
    );
    expect(texts.join("")).not.toContain("START SENTINEL");
    expect(texts.join("")).not.toContain("END SENTINEL");
    expect(texts.join("")).toContain("were cut during context compaction");
    const prompt = String(summarizer.mock.calls[0]?.[0]?.messages?.[0]?.content);
    expect(prompt).toContain("START SENTINEL");
  });

  it("clips a summary that is over the threshold instead of throwing", async () => {
    const history = [
      ...OLD_BULK,
      user("do the thing"),
      assistant("working on it"),
      user("still there?"),
    ];
    const summarizer = summarizeWith("s".repeat(400_000));

    const result = await compactHistory(
      history,
      { recentWindowSize: 1, threshold: TIGHT_THRESHOLD },
      summarizer,
    );

    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(estimateTokens(result)).toBeLessThanOrEqual(TIGHT_THRESHOLD);
    expect(JSON.stringify(result)).toContain("chars omitted");
    expect(result.at(-1)).toEqual(user("still there?"));
  });

  it("clips the summary when compaction shrinks the history but leaves it over the threshold", async () => {
    const history = [user("notes ".repeat(9_000)), assistant("ok"), user("go on")];

    const summarizer = summarizeWith("s".repeat(45_000));
    const result = await compactHistory(
      history,
      { recentWindowSize: 1, threshold: THRESHOLD },
      summarizer,
    );

    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(estimateTokens(result)).toBeLessThanOrEqual(THRESHOLD);
    expect(result.at(-1)).toEqual(user("go on"));
  });

  it("swaps a file too big to fit in the request for a note and keeps the text", async () => {
    const request: ModelMessage = {
      content: [
        { text: "Summarize this scan.", type: "text" },
        { data: "A".repeat(200_000), mediaType: "application/pdf", type: "file" },
      ],
      role: "user",
    };
    const summarizer = summarizeWith("checkpoint text");

    const result = await compactHistory(
      [...OLD_BULK, assistant("ok"), request],
      { recentWindowSize: 1, threshold: TIGHT_THRESHOLD + 600 },
      summarizer,
    );

    expect(estimateTokens(result)).toBeLessThanOrEqual(TIGHT_THRESHOLD + 600);
    const last = JSON.stringify(result.at(-1));
    expect(last).toContain("Summarize this scan.");
    expect(last).toContain("file in this message was omitted");
    expect(last).not.toContain("AAAA");
  });

  it("swaps the file for a note when the request is only a file", async () => {
    const request: ModelMessage = {
      content: [{ data: "A".repeat(200_000), mediaType: "application/pdf", type: "file" }],
      role: "user",
    };

    const result = await compactHistory(
      [...OLD_BULK, assistant("ok"), request],
      { recentWindowSize: 1, threshold: TIGHT_THRESHOLD + 600 },
      summarizeWith("checkpoint text"),
    );

    expect(estimateTokens(result)).toBeLessThanOrEqual(TIGHT_THRESHOLD + 600);
    expect(result.at(-1)?.role).toBe("user");
    expect(JSON.stringify(result.at(-1))).toContain("file in this message was omitted");
  });

  it("caps a clipped summary to at most half the threshold so the next turn has headroom", async () => {
    const threshold = 10_000;
    const result = await compactHistory(
      [user("old notes ".repeat(5_000)), assistant("ok"), user("go on")],
      { recentWindowSize: 1, threshold },
      summarizeWith("s".repeat(200_000)),
    );

    expect(estimateTokens(result.slice(0, 1))).toBeLessThanOrEqual(threshold / 2);
    expect(estimateTokens(result)).toBeLessThanOrEqual(threshold);
    expect(JSON.stringify(result[0])).toContain("chars omitted");
    expect(result.at(-1)).toEqual(user("go on"));
  });

  describe("with room for the next tool step", () => {
    const fixedTokens = 37_000;
    const trigger = 39_600;
    const historyThreshold = trigger - fixedTokens - COMPACTION_PROMPT_OVERHEAD_TOKENS;
    const toolStep = (callId: string) => toolExchange({ callId, payloadChars: 1_400 });

    it("clips a long summary so another tool step does not trigger compaction again", async () => {
      const { messages: result } = await compactMessages(
        [user("old notes ".repeat(2_000)), user("go on"), ...toolStep("call-1")],
        {
          nextStepRoom: "required",
          recentWindowSize: 10,
          target: 1,
          threshold: historyThreshold,
        },
        summarizeWith("Checkpoint. " + "word ".repeat(4_000)),
      );

      expect(result[0]?.content).toContain("Checkpoint.");
      expect(result[0]?.content).toContain("chars omitted");
      expect(estimateTokens([...result, ...toolStep("call-2")])).toBeLessThanOrEqual(
        historyThreshold,
      );
    });

    it.each(["required", "optional"] as const)(
      "compacts as before when one tool step is bigger than the history budget (%s)",
      async (nextStepRoom) => {
        const request = user("Read the export.");

        const { messages: result, stage } = await compactMessages(
          [request, ...toolResultExchange({ type: "text", value: "x".repeat(400_000) })],
          { nextStepRoom, recentWindowSize: 10, target: 1, threshold: 90_000 },
          summarizeWith("Alice read the export."),
        );

        expect(stage).toBe("summary-only");
        expect(result).toEqual([...checkpointHead("Alice read the export."), request]);
      },
    );

    it("does not resummarize a checkpoint that has no room to shrink", async () => {
      const summarizer = summarizeWith("The same task is still in progress.");

      await expect(
        compactHistory(
          [...checkpointHead(""), user("Continue the task.")],
          { nextStepRoom: "required", recentWindowSize: 1, threshold: 1_000 },
          summarizer,
        ),
      ).rejects.toThrow(/too few to compact/);
      expect(summarizer).not.toHaveBeenCalled();
    });

    it("summarizes a checkpoint that cannot shrink when no wider retry follows", async () => {
      const summarizer = summarizeWith("The same task is still in progress.");

      await compactHistory(
        [...checkpointHead(""), user("Continue the task.")],
        { nextStepRoom: "optional", recentWindowSize: 1, threshold: 1_000 },
        summarizer,
      );

      expect(summarizer).toHaveBeenCalledOnce();
    });
  });

  it("drops the tail before it clips the summary", async () => {
    const summary = "the whole summary ".repeat(120);
    const history = [
      user("old notes ".repeat(2_000)),
      assistant("a reply ".repeat(400)),
      user("go on"),
    ];

    const result = await compactHistory(
      history,
      { recentWindowSize: 2, threshold: 1_200 },
      summarizeWith(summary),
    );

    expect(JSON.stringify(result)).toContain(summary);
    expect(JSON.stringify(result)).not.toContain("a reply a reply");
    expect(result.at(-1)).toEqual(user("go on"));
  });

  it("compacts when the request is shorter than its cut note", async () => {
    const result = await compactHistory(
      [...OLD_BULK, assistant("ok"), user("hi")],
      { recentWindowSize: 1, threshold: 60 },
      summarizeWith("x"),
      true,
    );

    expect(result.at(-1)).toEqual(user("hi"));
    expect(estimateTokens(result)).toBeLessThanOrEqual(60);
  });

  it("keeps a file that fits beside the request", async () => {
    const pdf = { data: "A".repeat(48_000), mediaType: "application/pdf", type: "file" as const };
    const request: ModelMessage = {
      content: [{ text: "Review this contract.", type: "text" }, pdf],
      role: "user",
    };
    const threshold = 60_000;
    expect(estimateTokens([request])).toBeLessThan(threshold / 2);

    const result = await compactHistory(
      [user("old notes ".repeat(30_000)), assistant("ok"), request, assistant("Reading it.")],
      { recentWindowSize: 1, threshold },
      summarizeWith("checkpoint text"),
    );

    expect(result).toContainEqual(request);
  });

  it("throws rather than return without the request when the room is below its note", async () => {
    const summarizer = summarizeWith("checkpoint text");

    await expect(
      compactHistory(
        [...OLD_BULK, assistant("ok"), user("Review this contract. ".repeat(200))],
        { recentWindowSize: 1, threshold: 60 },
        summarizer,
      ),
    ).rejects.toThrow(/leave only ~60 tokens/);
    expect(summarizer).not.toHaveBeenCalled();
  });

  it("throws before summarizing when the fixed part alone leaves no room", async () => {
    const summarizer = summarizeWith("checkpoint text");

    await expect(
      compactHistory([...OLD_BULK, user("hi")], { recentWindowSize: 1, threshold: 1 }, summarizer),
    ).rejects.toThrow(/leave only ~1 tokens/);
    expect(summarizer).not.toHaveBeenCalled();
  });

  it("shortens a huge tool result in the kept tail instead of cutting the request or throwing", async () => {
    const request = user("Read the file and report what is in it.");
    const history: ModelMessage[] = [
      user("old notes ".repeat(6_000)),
      assistant("Done."),
      request,
      ...toolExchange({ callId: "call-0", payloadChars: 140_000 }),
    ];

    const result = await compactHistory(
      history,
      { recentWindowSize: 4, threshold: 30_000 },
      summarizeWith("checkpoint text"),
    );

    expect(result).toContainEqual(request);
    expect(JSON.stringify(result)).toContain("Truncated by eve");
    expect(JSON.stringify(result)).not.toContain("cut during context compaction");
    expect(estimateTokens(result)).toBeLessThan(30_000);
  });

  it("never keeps more than the budget word for word", async () => {
    const history: ModelMessage[] = [
      user("start"),
      ...Array.from({ length: 12 }, (_, index) =>
        toolExchange({ callId: `call-${index}`, payloadChars: 1_800 }),
      ).flat(),
    ];

    const result = await compactHistory(
      history,
      { recentWindowSize: 40, threshold: 10_000 },
      summarizeWith("checkpoint text"),
      true,
    );

    expect(estimateTokens(result.slice(2))).toBeLessThanOrEqual(BUDGET);
  });

  it("replays the latest request, not an older oversized task, when the latest has no text", async () => {
    const pdfRequest: ModelMessage = {
      content: [
        {
          data: new URL("https://example.com/report.pdf"),
          mediaType: "application/pdf",
          type: "file",
        },
      ],
      role: "user",
    };
    const history: ModelMessage[] = [
      { content: "OBSOLETE TASK ".repeat(4_000), role: "user" },
      assistant("Done."),
      pdfRequest,
      assistant("Working"),
    ];

    const result = await compactHistory(
      history,
      { recentWindowSize: 1, threshold: 10_000 },
      summarizeWith("checkpoint text"),
    );

    expect(JSON.stringify(result)).not.toContain("OBSOLETE TASK");
    expect(result).toContainEqual(pdfRequest);
  });

  it.each([0.8, 0.9])(
    "compacts a few times, not on every step, when the request takes %s of the threshold",
    async (share) => {
      const threshold = 40_000;
      const summarizer = summarizeWith("checkpoint text");
      let history: ModelMessage[] = [
        user("large request ".repeat(Math.floor((threshold * share * 4) / 14))),
      ];
      let compactions = 0;

      for (let step = 1; step <= 20; step += 1) {
        history.push(
          ...toolExchange({
            callId: `call-${step}`,
            payloadChars: Math.floor(threshold * 0.06 * 4),
          }),
        );
        const stepConfig = config(history, threshold);
        if (shouldCompact(history, stepConfig)) {
          compactions += 1;
          history = await compactHistory(history, stepConfig, summarizer);
        }
      }

      expect(compactions).toBeLessThanOrEqual(5);
    },
  );

  it("cuts the request when the previous checkpoint is what pushes the history over the limit", async () => {
    const history: ModelMessage[] = [
      ...checkpointHead("p".repeat(12_000)),
      user("r".repeat(34_000)),
    ];

    const result = await compactHistory(
      history,
      { recentWindowSize: 1, threshold: 10_000 },
      summarizeWith("z".repeat(8_000)),
    );

    expect(JSON.stringify(result)).toContain("were cut during context compaction");
  });

  it("replays a folded-away request whose content is an array of parts", async () => {
    const request: ModelMessage = {
      content: [{ text: "review the storefront", type: "text" }],
      role: "user",
    };
    const history: ModelMessage[] = [request, assistant("Working on it.")];

    const result = await compactHistory(
      history,
      { recentWindowSize: 1, threshold: 10_000 },
      summarizeWith("checkpoint text"),
      true,
    );

    expect(result.at(-1)).toEqual(request);
  });
});

describe("compactMessages: current-turn preservation", () => {
  function earlierTurns(count: number, payloadChars = 30_000): ModelMessage[] {
    return Array.from({ length: count }, (_, turn): ModelMessage[] => [
      user(`Earlier turn ${turn} request`),
      ...toolExchange({ callId: `earlier-${turn}-a`, payloadChars }),
      ...toolExchange({ callId: `earlier-${turn}-b`, payloadChars }),
      assistant(`Earlier turn ${turn} answer`),
    ]).flat();
  }

  it("keeps the current turn byte-identical and summarizes only earlier turns when it fits under the threshold", async () => {
    const earlier = earlierTurns(6);
    const contract = user(`CONTRACT_START ${"clause text ".repeat(10_000)} CONTRACT_END`);
    const currentTurn: ModelMessage[] = [
      contract,
      ...toolExchange({ callId: "cur-1", payloadChars: 9_000 }),
      ...toolExchange({ callId: "cur-2", payloadChars: 9_000 }),
      ...toolExchange({ callId: "cur-3", payloadChars: 9_000 }),
    ];
    expect(currentTurn).toHaveLength(7);
    expect(estimateTokens(currentTurn)).toBeGreaterThan(30_000);
    expect(estimateTokens(currentTurn)).toBeLessThan(60_000);

    const summarizer = summarizeWith("Earlier turns summarized.");
    const { messages: result, stage } = await compactMessages(
      [...earlier, ...currentTurn],
      {
        contextWindowTokens: 200_000,
        recentWindowSize: 10,
        target: 40_000,
        threshold: 60_000,
      },
      summarizer,
    );

    expectWellFormedCompaction(result, 60_000);
    expect(stage).toBe("tail");
    expect(summarizer).toHaveBeenCalledOnce();
    expect(result).toEqual([...checkpointHead("Earlier turns summarized."), ...currentTurn]);
    expect(result.slice(1)).toEqual(currentTurn);
    const transcript = summarizerTranscript(summarizer);
    expect(transcript).toContain("Earlier turn 0 request");
    expect(transcript).not.toContain("CONTRACT_START");
    expect(transcript).not.toContain("CONTRACT_END");
    expect(transcript).not.toContain("cur-1");
  });

  it("keeps image tool results in the current turn intact instead of stubbing them", async () => {
    const base64 = "iVBORw0KGgo".repeat(500);
    const imageCall: ModelMessage = {
      content: [
        {
          input: { path: "diagram.png" },
          toolCallId: "read-img",
          toolName: "read_file",
          type: "tool-call",
        },
      ],
      role: "assistant",
    };
    const imageResult: ModelMessage = {
      content: [
        {
          output: {
            type: "content",
            value: [
              {
                data: { data: base64, type: "data" },
                filename: "diagram.png",
                mediaType: "image/png",
                type: "file",
              },
            ],
          } as never,
          toolCallId: "read-img",
          toolName: "read_file",
          type: "tool-result",
        },
      ],
      role: "tool",
    };
    const currentTurn: ModelMessage[] = [
      user("Describe the architecture in diagram.png."),
      imageCall,
      imageResult,
    ];
    const { result, summarizer } = await compact([...earlierTurns(4), ...currentTurn], {
      recentWindowSize: 10,
      target: 50_000,
      threshold: 100_000,
    });

    expect(summarizer).toHaveBeenCalledOnce();
    expect(result.slice(1)).toEqual(currentTurn);
    expect(JSON.stringify(result)).not.toContain("Attached file diagram.png");
    expect(JSON.stringify(result)).toContain(base64);
  });

  it("keeps a large single-message current turn intact when it exceeds the fixed-tail budget but fits under the threshold", async () => {
    const contract = user(`LARGE_DOC_HEAD ${"section body ".repeat(8_000)} LARGE_DOC_TAIL`);
    expect(estimateTokens([contract])).toBeGreaterThan(20_000);
    expect(estimateTokens([contract])).toBeLessThan(60_000);

    const summarizer = summarizeWith("Earlier turns summarized.");
    const { messages: result } = await compactMessages(
      [...earlierTurns(4), contract],
      {
        contextWindowTokens: 200_000,
        recentWindowSize: 10,
        target: 40_000,
        threshold: 60_000,
      },
      summarizer,
    );

    expectWellFormedCompaction(result, 60_000);
    expect(result).toEqual([...checkpointHead("Earlier turns summarized."), contract]);
    expect(summarizerTranscript(summarizer)).not.toContain("LARGE_DOC_HEAD");
  });

  it("appends Continue when a preserved current turn ends on assistant content", async () => {
    const currentTurn: ModelMessage[] = [
      user("Draft the migration plan."),
      assistant("Step 1: back up the database."),
    ];
    const { result, summarizer } = await compact([...earlierTurns(3), ...currentTurn], {
      threshold: 60_000,
    });

    expect(summarizer).toHaveBeenCalledOnce();
    expect(result).toEqual([
      ...checkpointHead("checkpoint text"),
      ...currentTurn,
      createFrameworkUserMessage("execution.continuation", "Continue."),
    ]);
  });

  it("falls back to the fixed-tail path when the current turn alone exceeds the threshold", async () => {
    const oversizedContract = user(`OVERSIZED_HEAD ${"clause ".repeat(35_000)} OVERSIZED_TAIL`);
    const currentTurn: ModelMessage[] = [
      oversizedContract,
      ...toolExchange({ callId: "cur-over", payloadChars: 9_000 }),
    ];
    expect(estimateTokens(currentTurn)).toBeGreaterThan(60_000);

    const summarizer = summarizeWith("Combined checkpoint.");
    const { messages: result } = await compactMessages(
      [...earlierTurns(3), ...currentTurn],
      {
        contextWindowTokens: 200_000,
        recentWindowSize: 10,
        target: 40_000,
        threshold: 60_000,
      },
      summarizer,
    );

    expectWellFormedCompaction(result, 60_000);
    expect(summarizer).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).toContain("were cut during context compaction");
  });

  it("keeps the fixed-tail path for between-turn compaction (resume=false)", async () => {
    const currentTurn: ModelMessage[] = [
      user("Analyze the report."),
      ...toolExchange({ callId: "cur-between", payloadChars: 9_000 }),
      assistant("Here is the analysis."),
    ];
    const summarizer = summarizeWith("Manual checkpoint.");
    const result = await compactHistory(
      [...earlierTurns(2), ...currentTurn],
      { recentWindowSize: 10, target: 40_000, threshold: 60_000 },
      summarizer,
      false,
      false,
    );

    expect(summarizer).toHaveBeenCalledOnce();
    expect(summarizerTranscript(summarizer)).toContain("Analyze the report.");
    expect(JSON.stringify(result)).toContain("Truncated by eve");
    expect(result.at(-1)).toEqual(assistant("Here is the analysis."));
  });

  it("does not preserve the current turn when only framework messages precede it", async () => {
    const announcement = createFrameworkUserMessage("context.state", "Deferred tools available.");
    const currentTurn: ModelMessage[] = [
      user("Inspect the repository."),
      ...toolExchange({ callId: "cur-only", payloadChars: 9_000 }),
    ];
    const summarizer = summarizeWith("Turn checkpoint.");
    const { messages: result } = await compactMessages(
      [announcement, ...currentTurn],
      {
        estimateRatio: 1,
        recentWindowSize: 10,
        target: 40_000,
        threshold: 60_000,
      },
      summarizer,
    );

    expectWellFormedCompaction(result, 60_000);
    expect(summarizerTranscript(summarizer)).toContain("Inspect the repository.");
    expect(JSON.stringify(result)).toContain("Truncated by eve");
  });

  it("clips an oversized summary while keeping the current turn intact", async () => {
    const currentTurn: ModelMessage[] = [
      user("Inspect the files."),
      ...toolExchange({ callId: "cur-clip", payloadChars: 4_000 }),
    ];
    const summarizer = summarizeWith("s".repeat(200_000));
    const { messages: result } = await compactMessages(
      [...earlierTurns(2), ...currentTurn],
      {
        estimateRatio: 1,
        recentWindowSize: 10,
        target: 10_000,
        threshold: 10_000,
      },
      summarizer,
    );

    expectWellFormedCompaction(result, 10_000);
    expect(summarizer).toHaveBeenCalledOnce();
    expect(result.slice(1)).toEqual(currentTurn);
    expect(JSON.stringify(result[0])).toContain("chars omitted");
  });

  it("keeps turn-anchored context instructions alongside the preserved current turn", async () => {
    const turnContext = anchorToTurn(
      createFrameworkUserMessage("context.instruction", "Active view: /contracts/42"),
      "turn_7",
    );
    const request = anchorToTurn(createUserMessage("user", "Review clause 4."), "turn_7");
    const currentTurn: ModelMessage[] = [
      turnContext,
      request,
      ...toolExchange({ callId: "cur-ctx", payloadChars: 9_000 }),
    ];
    const summarizer = summarizeWith("Earlier turns summarized.");
    const { messages: result } = await compactMessages(
      [...earlierTurns(2), ...currentTurn],
      { recentWindowSize: 10, target: 40_000, threshold: 60_000 },
      summarizer,
    );

    expectWellFormedCompaction(result, 60_000);
    expect(result).toEqual([...checkpointHead("Earlier turns summarized."), ...currentTurn]);
    expect(summarizerTranscript(summarizer)).not.toContain("Active view: /contracts/42");
  });
});

describe("compactMessages: oversized previousCheckpoint and unanswered user messages", () => {
  it("recovers from an oversized previousCheckpoint within summary budget and caps non-shrinking summaries to half the threshold", async () => {
    const huge = `HEAD_MARKER ${"archived context ".repeat(36_000)} TAIL_MARKER`;
    const prompts: number[] = [];
    const summarizer = vi.fn(
      async (prompt: { readonly messages: ModelMessage[]; readonly system: string }) => {
        prompts.push(
          estimateTokens([{ content: prompt.system, role: "system" }, ...prompt.messages]),
        );
        return huge;
      },
    );

    const threshold = 92_500;
    const { messages: result } = await compactWith(
      [...checkpointHead(huge), user("OK")],
      {
        estimate: estimateTokens,
        recentWindowSize: 10,
        target: 50_000,
        threshold: threshold - COMPACTION_PROMPT_OVERHEAD_TOKENS,
      },
      summarizer,
      false,
      true,
      threshold,
    );

    expect(prompts.length).toBeGreaterThanOrEqual(1);
    for (const tokens of prompts) {
      expect(tokens).toBeLessThanOrEqual(threshold);
    }
    expect(estimateTokens(result.slice(0, 1))).toBeLessThanOrEqual(
      Math.floor((threshold - COMPACTION_PROMPT_OVERHEAD_TOKENS) / 2),
    );
    expect(estimateTokens(result) + COMPACTION_PROMPT_OVERHEAD_TOKENS).toBeLessThan(threshold);
    expect(result.at(-1)).toEqual(user("OK"));
  });

  it("chunk-summarizes an oversized previousCheckpoint when the summarizer shrinks chunks", async () => {
    const huge = `FIRST_CHUNK ${"chapter text ".repeat(36_000)} LAST_CHUNK`;
    const prompts: { readonly text: string; readonly tokens: number }[] = [];
    const summarizer = vi.fn(
      async (prompt: { readonly messages: ModelMessage[]; readonly system: string }) => {
        const text = String(prompt.messages[0]?.content ?? "");
        prompts.push({
          text,
          tokens: estimateTokens([{ content: prompt.system, role: "system" }, ...prompt.messages]),
        });
        return "Compact summary of chunk.";
      },
    );

    const { messages: result } = await compactWith(
      [...checkpointHead(huge), user("OK")],
      {
        estimate: estimateTokens,
        recentWindowSize: 10,
        target: 50_000,
        threshold: 90_000,
      },
      summarizer,
      false,
      true,
      92_500,
    );

    expect(prompts.length).toBeGreaterThan(1);
    for (const prompt of prompts) {
      expect(prompt.tokens).toBeLessThanOrEqual(92_500);
    }
    expect(prompts.some((p) => p.text.includes("FIRST_CHUNK"))).toBe(true);
    expect(prompts.some((p) => p.text.includes("LAST_CHUNK"))).toBe(true);
    expect(result).toEqual([...checkpointHead("Compact summary of chunk."), user("OK")]);
  });

  it("preserves all trailing unanswered user messages in arrival order during forced compaction", async () => {
    const messages: ModelMessage[] = [
      user("Earlier turn."),
      assistant("Earlier reply."),
      user("First unanswered message"),
      user("Second unanswered message"),
    ];

    const result = await compactHistory(
      messages,
      { recentWindowSize: 10, target: 1_000, threshold: 2_000 },
      summarizeWith("Forced checkpoint"),
      true,
      true,
    );

    expect(result).toEqual([
      ...checkpointHead("Forced checkpoint"),
      user("First unanswered message"),
      user("Second unanswered message"),
    ]);
  });

  it("preserves earlier unanswered user messages across an active tool step during forced compaction", async () => {
    const messages: ModelMessage[] = [
      user("Earlier turn."),
      assistant("Earlier reply."),
      user("First unanswered request"),
      ...toolExchange({ callId: "c1", payloadChars: 200 }),
      user("Steered follow-up"),
    ];

    const result = await compactHistory(
      messages,
      { recentWindowSize: 10, target: 1_000, threshold: 2_000 },
      summarizeWith("Forced checkpoint"),
      true,
      true,
    );

    expect(result).toEqual([
      ...checkpointHead("Forced checkpoint"),
      user("First unanswered request"),
      user("Steered follow-up"),
    ]);
  });

  it("does not replay earlier turns that ended on tool steps during forced compaction", async () => {
    const messages: ModelMessage[] = [
      user("Turn 1: delete the staging database."),
      {
        content: [
          { text: "Done, deleting now.", type: "text" },
          { input: {}, toolCallId: "a", toolName: "bash", type: "tool-call" },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "text", value: "ok" },
            toolCallId: "a",
            toolName: "bash",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
      user("Turn 2: email the team."),
      {
        content: [
          { text: "Sent.", type: "text" },
          { input: {}, toolCallId: "b", toolName: "email", type: "tool-call" },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "text", value: "ok" },
            toolCallId: "b",
            toolName: "email",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
      user("Turn 3: current request."),
      ...toolExchange({ callId: "c", payloadChars: 200 }),
    ];

    const result = await compactHistory(
      messages,
      { recentWindowSize: 10, target: 1_000, threshold: 2_000 },
      summarizeWith("Forced checkpoint"),
      true,
      true,
    );

    expect(result).toEqual([
      ...checkpointHead("Forced checkpoint"),
      user("Turn 3: current request."),
    ]);
  });

  it("bounds aggregate summary prompts when many near-2,000-char messages exceed a small summary budget", async () => {
    const posts: ModelMessage[] = Array.from({ length: 50 }, (_, index) =>
      user(`POST_${index}: ${"thread detail ".repeat(135)}`),
    );
    const promptTokens: number[] = [];
    const promptTexts: string[] = [];
    const summarizer = vi.fn(
      async (prompt: { readonly messages: ModelMessage[]; readonly system: string }) => {
        promptTokens.push(
          estimateTokens([{ content: prompt.system, role: "system" }, ...prompt.messages]),
        );
        promptTexts.push(String(prompt.messages[0]?.content ?? ""));
        return "Compact thread summary.";
      },
    );

    const summaryBudget = 7_200;
    const { messages: result } = await compactWith(
      posts,
      {
        estimate: estimateTokens,
        recentWindowSize: 10,
        target: 4_000,
        threshold: summaryBudget - COMPACTION_PROMPT_OVERHEAD_TOKENS,
      },
      summarizer,
      false,
      true,
      summaryBudget,
    );

    expect(summarizer).toHaveBeenCalledOnce();
    expect(promptTokens[0]!).toBeLessThanOrEqual(summaryBudget);
    expect(promptTexts[0]!).toContain("POST_0:");
    expect(promptTexts[0]!).toContain("POST_49:");
    expect(estimateTokens(result)).toBeLessThanOrEqual(summaryBudget);
  });

  it("throws CompactionOverLimitError before calling the summarizer when minimal transcript entries exceed the summary budget", async () => {
    const many: ModelMessage[] = Array.from({ length: 300 }, (_, index) =>
      user(`Msg ${index}: keep note active`),
    );
    const summarizer = vi.fn(async () => "Should not run.");

    await expect(
      compactWith(
        many,
        {
          estimate: estimateTokens,
          recentWindowSize: 2,
          target: 1_000,
          threshold: 1_500,
        },
        summarizer,
        false,
        true,
        1_200,
      ),
    ).rejects.toThrow(/summary budget/i);
    expect(summarizer).not.toHaveBeenCalled();
  });

  it("keeps a previous checkpoint intact when the complete summary prompt fits within summaryBudget", async () => {
    const checkpoint = `CP_START ${"retained session fact. ".repeat(650)} CP_MIDDLE ${"more fact. ".repeat(200)} CP_END`;
    const prompts: string[] = [];
    const summarizer = vi.fn(
      async (prompt: { readonly messages: ModelMessage[]; readonly system: string }) => {
        prompts.push(String(prompt.messages[0]?.content ?? ""));
        return "Merged checkpoint.";
      },
    );

    const summaryBudget = 5_200;
    await compactWith(
      [...checkpointHead(checkpoint), user("One short follow-up.")],
      {
        estimate: estimateTokens,
        recentWindowSize: 2,
        target: 3_000,
        threshold: 4_800,
      },
      summarizer,
      false,
      true,
      summaryBudget,
    );

    expect(summarizer).toHaveBeenCalledOnce();
    expect(prompts[0]).toContain("CP_START");
    expect(prompts[0]).toContain("CP_MIDDLE");
    expect(prompts[0]).toContain("CP_END");
    expect(prompts[0]).toContain("One short follow-up.");
  });
});

function isCheckpoint(message: ModelMessage): boolean {
  if (message.summary === true) return true;
  return message.content === CHECKPOINT_MARKER;
}
