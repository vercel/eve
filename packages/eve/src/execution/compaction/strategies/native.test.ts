import { describe, expect, it, vi } from "vitest";

import { toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type {
  Harness,
  HarnessCompactContext,
  HarnessNativeCompaction,
} from "#shared/harness-definition.js";

import { nativeCompaction } from "./native.js";

const history: EveModelMessage[] = [
  { content: "First.", kind: "user", role: "user" },
  { content: [{ text: "Answer.", type: "text" }], role: "assistant" },
];

const run = (harness: Harness, ctx: HarnessCompactContext) =>
  harness.layers[0]!.compact!(ctx, async () => undefined);

function context(nativeCompact?: HarnessNativeCompaction["compact"]): HarnessCompactContext {
  return {
    abortSignal: new AbortController().signal,
    call: vi.fn(),
    channel: { kind: "unknown", metadata: {} },
    estimate: (messages) => estimateTokens(toAiSdkMessages(messages)),
    fixedTokens: 0,
    getHistory: async () => history,
    getInstructions: async () => [],
    getPromptMessages: async () => undefined,
    getTasks: async () => undefined,
    getTools: async () => ({}),
    input: "",
    model: { contextWindowTokens: 100_000, id: "gpt-5", provider: "openai.responses" },
    ...(nativeCompact !== undefined && {
      native: {
        compact: nativeCompact,
        isEnabled: async () => true,
        preserveNativeRecords: async (summarize) => await summarize(context(nativeCompact)),
      },
    }),
    now: new Date(0),
    overflow: false,
    requested: false,
    session: { id: "session" } as never,
    tokens: 95_000,
    turn: null,
    view: {} as never,
  };
}

describe("nativeCompaction()", () => {
  it("runs the model's own compaction at the configured fraction", async () => {
    const compact = vi.fn(async () => history);
    const result = await run(nativeCompaction({ threshold: 0.8 }), context(compact));

    expect(result).toBe(history);
    expect(compact).toHaveBeenCalledWith({ threshold: 0.8 });
  });

  it.each([
    ["below the threshold", { requested: false, tokens: 10 }],
    ["on a requested compaction", { requested: true }],
    ["on an overflow retry", { overflow: true }],
  ])(
    "throws on a model with no native compaction, %s, without summarizing",
    async (_name, flags) => {
      const ctx = { ...context(), ...flags };

      await expect(run(nativeCompaction(), ctx)).rejects.toThrow(
        /openai\.responses\/gpt-5 has none.*createCompactionHarness\(\) or textCompaction\(\)/,
      );
      expect(ctx.call).not.toHaveBeenCalled();
    },
  );

  it("rejects a threshold outside 0 to 1 when it is built", () => {
    expect(() => nativeCompaction({ threshold: 2 })).toThrow();
  });
});
