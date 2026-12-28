import "#hosts/register-eve-host.js";

import type { ModelMessage, ToolSet } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createCoreSession, memory } from "#embed/core-session.js";
import { withoutAnthropicCompaction } from "#execution/compaction/anthropic.js";
import { checkHistory } from "#execution/compaction/check.js";
import { getInputTokenCount } from "#execution/compaction/engine.js";
import { withoutOpenAICompaction } from "#execution/compaction/openai.js";
import { compactMessages } from "#execution/compaction/strategies/default-engine.js";
import { textCompactionStrategy } from "#execution/compaction/strategies/text.js";
import { isRetryableStatus } from "#execution/model-port/call/errors.js";
import {
  modelInstructions,
  prepareStepRequest,
  withTrailingUserNote,
} from "#execution/model-port/call/request.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import {
  applyConversationCacheControl,
  applyLastToolCacheBreakpoint,
  applySystemCacheBreakpoint,
  resolveBaseModelProfile,
} from "#execution/model-port/prompt-cache.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { createUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import type { HarnessSession } from "#harness/types.js";
import { CompactionResultOverLimitError } from "#shared/compaction-over-limit-error.js";
import { isObject } from "#shared/guards.js";
import { defineHarness } from "#shared/harness-definition.js";
import {
  attachAdversarialProviderOptions,
  mutateWireTranscript,
  PROVIDER_WIRE_CORPUS,
  TINY_PDF_BASE64,
  TINY_PNG_BASE64,
  type CorpusProvider,
} from "#testing/provider-wire-corpus.js";
import { createScriptedModel } from "#testing/scripted-model.js";

const ANTHROPIC_MAX_CACHE_BREAKPOINTS = 4;
const TARGET_PROVIDERS: readonly {
  readonly model: { readonly modelId: string; readonly provider: string };
  readonly provider: CorpusProvider;
}[] = [
  { model: { modelId: "claude-sonnet-4-6", provider: "anthropic" }, provider: "anthropic" },
  { model: { modelId: "gpt-5.4", provider: "openai.responses" }, provider: "openai" },
  { model: { modelId: "gemini-2.5-pro", provider: "google.vertex" }, provider: "google" },
];

function countAnthropicCacheBreakpoints(
  messages: readonly ModelMessage[],
  tools: ToolSet = {},
): number {
  let count = 0;
  const hasCacheControl = (providerOptions: unknown): boolean => {
    if (!isObject(providerOptions)) return false;
    const anth = providerOptions.anthropic;
    return isObject(anth) && (anth.cacheControl !== undefined || anth.cache_control !== undefined);
  };
  for (const message of messages) {
    if (hasCacheControl(message.providerOptions)) count += 1;
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (isObject(part) && "providerOptions" in part && hasCacheControl(part.providerOptions)) {
          count += 1;
        }
      }
    }
  }
  for (const tool of Object.values(tools)) {
    if (
      isObject(tool) &&
      hasCacheControl((tool as { readonly providerOptions?: unknown }).providerOptions)
    ) {
      count += 1;
    }
  }
  return count;
}

function assertDeeplyFrozen(value: unknown, path = "root"): void {
  if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) return;
  expect(Object.isFrozen(value), `${path} must be frozen`).toBe(true);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertDeeplyFrozen(item, `${path}[${index}]`));
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    assertDeeplyFrozen(item, `${path}.${key}`);
  }
}

function stripCrossProviderCompaction(
  messages: readonly HarnessModelMessage[],
  target: CorpusProvider,
): HarnessModelMessage[] {
  let out = [...messages];
  if (target !== "anthropic") out = withoutAnthropicCompaction(out);
  if (target !== "openai") out = withoutOpenAICompaction(out);
  return out;
}

function extractMessageText(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ");
}

describe("model-port and compaction wire invariants (corpus + seeded property fuzzer)", () => {
  it("keeps estimateTokens 100% invariant (0 delta) to arbitrary providerOptions across every role, part type, corpus transcript, and 30 seeded mutations", () => {
    const roleAndPartCases: readonly ModelMessage[] = [
      { content: "System instructions for the agent.", role: "system" },
      {
        content: [
          { text: "User prose with attachment.", type: "text" },
          { data: TINY_PNG_BASE64, mediaType: "image/png", type: "file" },
          { image: TINY_PNG_BASE64, mediaType: "image/png", type: "image" },
        ],
        role: "user",
      },
      {
        content: [
          { text: "Thinking carefully.", type: "reasoning" },
          { kind: "openai.compaction", type: "custom" },
          {
            input: { query: "status" },
            toolCallId: "inv_call_1",
            toolName: "lookup",
            type: "tool-call",
          },
          { text: "Checking now.", type: "text" },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                { text: "Tool output summary.", type: "text" },
                { data: TINY_PDF_BASE64, mediaType: "application/pdf", type: "file-data" },
              ],
            },
            toolCallId: "inv_call_1",
            toolName: "lookup",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const decoratedRoles = attachAdversarialProviderOptions(roleAndPartCases, 100_000);
    for (let i = 0; i < roleAndPartCases.length; i += 1) {
      expect(estimateTokens([decoratedRoles[i]!]) - estimateTokens([roleAndPartCases[i]!])).toBe(0);
      expect(estimateTokens(decoratedRoles[i]!) - estimateTokens(roleAndPartCases[i]!)).toBe(0);
    }
    expect(estimateTokens(decoratedRoles) - estimateTokens(roleAndPartCases)).toBe(0);

    const cache = { ttl: "1h" as const };
    for (const entry of PROVIDER_WIRE_CORPUS) {
      const decorated = attachAdversarialProviderOptions(entry.messages, 100_000);
      const cached = applyConversationCacheControl(entry.messages, cache);
      expect(estimateTokens(decorated) - estimateTokens(entry.messages), `corpus:${entry.id}`).toBe(
        0,
      );
      expect(
        estimateTokens(cached) - estimateTokens(entry.messages),
        `corpus-cache:${entry.id}`,
      ).toBe(0);
    }

    for (let seed = 1; seed <= 30; seed += 1) {
      const baseEntry = PROVIDER_WIRE_CORPUS[(seed - 1) % PROVIDER_WIRE_CORPUS.length]!;
      const mutated = mutateWireTranscript(baseEntry.messages, seed);
      const decorated = attachAdversarialProviderOptions(mutated, seed === 1 ? 100_000 : 8_192);
      expect(estimateTokens(decorated) - estimateTokens(mutated), `seed:${seed}`).toBe(0);
    }

    const visibleToolJson: ModelMessage = {
      content: [
        {
          output: {
            type: "json",
            value: {
              providerOptions: { unknownFutureProvider: { opaqueBlob: "A".repeat(40_000) } },
            },
          },
          toolCallId: "visible_1",
          toolName: "read_file",
          type: "tool-result",
        },
      ],
      role: "tool",
    };
    expect(estimateTokens([visibleToolJson])).toBeGreaterThan(9_000);
  });

  it("preserves codec round-trips, deep immutability, hostile mutation isolation, checkHistory, and <= 4 Anthropic breakpoints across corpus + 30 seeded mutations", () => {
    const cache = { ttl: "5m" as const };
    const sampleTools: ToolSet = {
      lookup: { description: "Lookup.", inputSchema: z.object({ query: z.string() }) },
    };
    const cases: readonly {
      readonly id: string;
      readonly messages: readonly HarnessModelMessage[];
    }[] = [
      ...PROVIDER_WIRE_CORPUS.map((entry) => ({
        id: `corpus:${entry.id}`,
        messages: attachAdversarialProviderOptions(entry.messages, 2_048),
      })),
      ...Array.from({ length: 30 }, (_, index) => {
        const seed = index + 1;
        const base = PROVIDER_WIRE_CORPUS[index % PROVIDER_WIRE_CORPUS.length]!;
        return {
          id: `seed:${seed}`,
          messages: mutateWireTranscript(base.messages, seed, { adversarialBlobSize: 2_048 }),
        };
      }),
    ];

    for (const testCase of cases) {
      const decoded = fromAiSdkMessages(testCase.messages);
      decoded.forEach((msg, index) => assertDeeplyFrozen(msg, `${testCase.id}[${index}]`));

      const firstEncoded = toAiSdkMessages(decoded) as HarnessModelMessage[];
      firstEncoded.forEach((msg, index) =>
        assertDeeplyFrozen(msg, `${testCase.id}:encoded[${index}]`),
      );
      const baselineTokens = estimateTokens(firstEncoded);

      expect(() => {
        (decoded[0] as { role: string }).role = "system";
      }).toThrow(TypeError);
      const arrayContentMsg = decoded.find((m) => Array.isArray(m.content));
      expect(arrayContentMsg).toBeDefined();
      expect(() => {
        (arrayContentMsg!.content as unknown[]).push({ text: "poison", type: "text" });
      }).toThrow(TypeError);
      const firstPart = (arrayContentMsg!.content as readonly unknown[])[0];
      if (isObject(firstPart)) {
        expect(() => {
          firstPart.type = "poisoned";
        }).toThrow(TypeError);
      }

      const secondEncoded = toAiSdkMessages(decoded) as HarnessModelMessage[];
      expect(secondEncoded).toEqual(firstEncoded);
      expect(estimateTokens(secondEncoded)).toBe(baselineTokens);
      expect(
        checkHistory(testCase.messages, secondEncoded, { limit: 1_000_000 }),
        testCase.id,
      ).toHaveLength(testCase.messages.length);

      const system = applySystemCacheBreakpoint([{ content: "sys", role: "system" }], cache);
      const cached = applyConversationCacheControl(secondEncoded, cache);
      const cachedTools = applyLastToolCacheBreakpoint(sampleTools, cache);
      expect(
        countAnthropicCacheBreakpoints([...system, ...cached], cachedTools),
        testCase.id,
      ).toBeLessThanOrEqual(ANTHROPIC_MAX_CACHE_BREAKPOINTS);
    }
  });

  it("compacts oversized corpus transcripts below threshold without re-triggering, preserves the active turn, and respects the <= 4 breakpoint cap", async () => {
    const cache = { ttl: "5m" as const };
    const sampleTools: ToolSet = {
      lookup: { description: "Lookup.", inputSchema: z.object({ query: z.string() }) },
    };

    for (const [index, entry] of PROVIDER_WIRE_CORPUS.entries()) {
      const oversized = mutateWireTranscript(entry.messages, 100 + index, {
        adversarialBlobSize: 100_000,
        extraTurns: 6,
        payloadRepeat: 60,
      });
      const beforeTokens = estimateTokens(oversized);
      const threshold = Math.max(400, Math.floor(beforeTokens * 0.45));
      expect(getInputTokenCount(oversized, {}), entry.id).toBeGreaterThan(threshold);

      const compacted = await compactMessages(
        oversized,
        {
          estimate: estimateTokens,
          nextStepRoom: "optional",
          recentWindowSize: 2,
          target: Math.floor(threshold * 0.7),
          threshold,
        },
        async () => "Concise checkpoint summary preserving key facts and next actions.",
      );

      const checked = checkHistory(oversized, compacted.messages, { limit: threshold });
      const afterTokens = estimateTokens(checked);
      expect(afterTokens, entry.id).toBeLessThanOrEqual(threshold);
      expect(afterTokens, entry.id).toBeLessThan(beforeTokens);
      expect(getInputTokenCount(checked, {}), entry.id).toBeLessThanOrEqual(threshold);

      const expectedActiveText = extractMessageText(oversized.at(-1)!);
      expect(extractMessageText(checked.at(-1)!), entry.id).toContain(expectedActiveText);

      const system = applySystemCacheBreakpoint([{ content: "sys", role: "system" }], cache);
      const cached = applyConversationCacheControl(checked, cache);
      const cachedTools = applyLastToolCacheBreakpoint(sampleTools, cache);
      expect(
        countAnthropicCacheBreakpoints([...system, ...cached], cachedTools),
        entry.id,
      ).toBeLessThanOrEqual(ANTHROPIC_MAX_CACHE_BREAKPOINTS);
    }

    let compactionRewrites = 0;
    const baseTextCompact = textCompactionStrategy({ thresholdTokens: 600 });
    const { model } = createScriptedModel(
      (call) => {
        const sys = call.prompt[0];
        if (
          sys?.role === "system" &&
          typeof sys.content === "string" &&
          sys.content.includes("Summarize")
        ) {
          return "Compact session checkpoint.";
        }
        return "Acknowledged after compaction.";
      },
      { chunkDelayInMs: null, modelId: "claude-sonnet-4-6", provider: "anthropic" },
    );
    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          compact: async (ctx, below) => {
            const rewritten = await baseTextCompact(ctx, below);
            if (rewritten !== undefined) compactionRewrites += 1;
            return rewritten;
          },
        }),
        model,
        modelContextWindowTokens: 4_000,
      },
      storage: memory(),
    });
    try {
      await session.send(`Initial large payload ${"alpha beta gamma ".repeat(120)}`);
      const turn2 = await session.send("Follow-up turn should compact once and settle.");
      expect(turn2.settledTurn?.isError).not.toBe(true);
      expect(turn2.settledTurn?.output).toBe("Acknowledged after compaction.");
      const rewritesAfterTurn2 = compactionRewrites;
      expect(rewritesAfterTurn2).toBe(1);
      const turn3 = await session.send("Short next turn should not immediately re-compact.");
      expect(turn3.settledTurn?.isError).not.toBe(true);
      expect(turn3.settledTurn?.output).toBe("Acknowledged after compaction.");
      expect(compactionRewrites).toBe(rewritesAfterTurn2);
    } finally {
      await session.close();
    }
  });

  it("replays every provider corpus transcript cleanly across Anthropic, OpenAI, and Google request shaping", () => {
    const sampleTools: ToolSet = {
      inspect_chart: { description: "Inspect chart.", inputSchema: z.object({}) },
    };
    const stubSession: HarnessSession = {
      compaction: {},
      continuationToken: "tok",
      history: [],
      sessionId: "cross-provider-replay",
    };

    for (const source of PROVIDER_WIRE_CORPUS) {
      const decoded = fromAiSdkMessages(attachAdversarialProviderOptions(source.messages, 4_096));
      const reencoded = toAiSdkMessages(decoded) as HarnessModelMessage[];

      for (const target of TARGET_PROVIDERS) {
        const profile = resolveBaseModelProfile(target.model as never);
        const stripped = stripCrossProviderCompaction(reencoded, target.provider);
        const shapedTail = withTrailingUserNote(
          stripped,
          undefined,
          profile,
        ) as HarnessModelMessage[];
        const prepared = prepareStepRequest({
          messages: shapedTail,
          profile,
          session: stubSession,
        });
        const instructions = modelInstructions({
          instructions: ["Core system policy.", "Operational guidance."],
          profile,
        });
        const systemMessages =
          instructions === undefined || typeof instructions === "string"
            ? []
            : Array.isArray(instructions)
              ? instructions
              : [instructions];
        const tools = profile.anthropicCache
          ? applyLastToolCacheBreakpoint(sampleTools, profile.anthropicCache)
          : sampleTools;

        const preparedMessages = prepared.messages ?? [];
        const label = `${source.id} -> ${target.provider}`;
        expect(
          checkHistory(stripped, preparedMessages, { limit: 1_000_000 }).length,
          label,
        ).toBeGreaterThan(0);
        expect(
          countAnthropicCacheBreakpoints([...systemMessages, ...preparedMessages], tools),
          label,
        ).toBeLessThanOrEqual(ANTHROPIC_MAX_CACHE_BREAKPOINTS);
      }
    }
  });

  it("enforces balanced tool call/result IDs and token limits in checkHistory", () => {
    const base = PROVIDER_WIRE_CORPUS[0]!.messages;
    const orphaned: HarnessModelMessage[] = [
      createUserMessage("user", "hi"),
      {
        content: [
          {
            output: { type: "text", value: "orphan" },
            toolCallId: "missing-call",
            toolName: "lookup",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];
    expect(() => checkHistory(base, orphaned, { limit: 1_000_000 })).toThrow(
      "no earlier message made",
    );

    const beforeTokens = estimateTokens(base);
    expect(() => checkHistory(base, base, { limit: Math.max(1, beforeTokens - 1) })).toThrow(
      CompactionResultOverLimitError,
    );
  });

  it("enforces context-limit invariants through production compaction", async () => {
    const overLimitModel = createScriptedModel(() => "ok", {
      chunkDelayInMs: null,
      modelId: "wire-limit-test",
      provider: "anthropic",
    });
    const overLimitSession = createCoreSession({
      agent: {
        harness: defineHarness({
          compact: async (ctx) => {
            const history = await ctx.getHistory();
            return history.length >= 2
              ? [
                  ...history,
                  { content: "oversized payload ".repeat(500), kind: "user", role: "user" },
                ]
              : undefined;
          },
        }),
        model: overLimitModel.model,
        modelContextWindowTokens: 500,
      },
      storage: memory(),
    });
    try {
      await overLimitSession.send("first turn");
      const result = await overLimitSession.send("trigger over-limit compaction");
      expect(result.settledTurn?.isError).toBe(true);
      expect(result.settledTurn?.output).toContain("the limit is");
    } finally {
      await overLimitSession.close();
    }
  });

  it("handles 15,000-deep nested tool-result JSON without stack overflow in estimateTokens", () => {
    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 15_000; i += 1) {
      deep = { child: deep };
    }
    const msg: ModelMessage = {
      content: [
        {
          output: { type: "json", value: deep as never },
          toolCallId: "deep-1",
          toolName: "deep_tool",
          type: "tool-result",
        },
      ],
      role: "tool",
    };
    expect(() => estimateTokens([msg])).not.toThrow();
    expect(estimateTokens([msg])).toBeGreaterThan(1_000);
  });

  it("treats HTTP 409 consistently as retryable", () => {
    expect(isRetryableStatus(409)).toBe(true);
    expect(isRetryableStatus(408)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(400)).toBe(false);
  });
});
