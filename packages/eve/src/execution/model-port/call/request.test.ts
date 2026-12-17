import type { LanguageModel, ModelMessage, SystemModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { createOpenAI } from "#compiled/@ai-sdk/openai/index.js";
import type { JsonObject } from "#shared/json.js";
import { announce } from "#definitions/messages.js";

import {
  CONTINUATION_MESSAGE,
  createFrameworkUserMessage,
  createUserMessage,
  TOOL_RESULT_BOUNDARY,
} from "#harness/messages.js";
import {
  cacheAwareWaitTtl,
  PROMPT_CACHE_ANNOUNCEMENT_KEY,
  promptCacheAnnouncement,
  withPromptCacheAnnouncement,
} from "#runtime/agent/cache-aware-waits.js";
import { modelInstructions, withToolResultBoundary, withTrailingUserNote } from "./request.js";

const other = { anthropicCache: undefined, gateway: false, provider: "openai" } as const;
const gatewayAuto = { anthropicCache: undefined, gateway: true, provider: "anthropic" } as const;
const direct = (ttl: "5m" | "1h") =>
  ({ anthropicCache: { ttl }, gateway: false, provider: "anthropic" }) as const;

const target = (
  profile: Parameters<typeof cacheAwareWaitTtl>[0]["profile"],
  enabled: boolean | undefined = true,
  model: LanguageModel = "anthropic/claude-sonnet-4.5",
) => ({ model, profile, reference: { promptCache: { experimentalCacheAwareWaits: enabled } } });

const marker = (ttl: "5m" | "1h") => ({
  anthropic: { cacheControl: { type: "ephemeral", ...(ttl === "1h" && { ttl }) } },
  bedrock: { cachePoint: { type: "default", ...(ttl === "1h" && { ttl }) } },
});

const autoCaching = { gateway: { caching: "auto" } };

describe("cache-aware waits", () => {
  it("disables announcements without a supported cache or the opt-in", async () => {
    for (const [t, options] of [
      [target(other), autoCaching],
      [{ model: "anthropic/claude-sonnet-4.5", profile: gatewayAuto, reference: {} }, autoCaching],
      [target(gatewayAuto, false), autoCaching],
      [target({ ...gatewayAuto, provider: "vercel" }), autoCaching],
    ] as const) {
      await expect(cacheAwareWaitTtl(t, options)).resolves.toBeUndefined();
    }
  });

  it("disables announcements on Gateway unless automatic caching is active", async () => {
    for (const options of [
      undefined,
      {},
      { gateway: {} },
      { gateway: { caching: "none" } },
      { gateway: { caching: "other" } },
    ]) {
      await expect(cacheAwareWaitTtl(target(gatewayAuto), options)).resolves.toBeUndefined();
    }
  });

  it("resolves effective TTL for Gateway auto and direct Anthropic caches", async () => {
    await expect(cacheAwareWaitTtl(target(gatewayAuto), autoCaching)).resolves.toBe("5m");
    await expect(cacheAwareWaitTtl(target(direct("5m")), undefined)).resolves.toBe("5m");
    await expect(cacheAwareWaitTtl(target(direct("1h")), undefined)).resolves.toBe("1h");
  });

  describe("explicit OpenAI cache lifetimes", () => {
    const sdkModel = (provider: string, modelId: string) =>
      ({ provider, modelId }) as LanguageModel;
    const retention24h = { openai: { promptCacheRetention: "24h" } };
    const ttl = (model: LanguageModel, options: Record<string, unknown> | undefined) =>
      cacheAwareWaitTtl(target(other, true, model), options);

    const ttl30m = { openai: { promptCacheOptions: { ttl: "30m" } } };
    const ttl12h = { openai: { promptCacheOptions: { ttl: "12h" } } };
    const cases = [
      ["openai.responses", "gpt-5.5", { openai: { promptCacheRetention: "in_memory" } }, "5m"],
      ["openai.responses", "gpt-5.5", retention24h, "24h"],
      ["openai.responses", "gpt-5.5", ttl30m, undefined],
      ["openai.responses", "gpt-5.5", ttl12h, undefined],
      ["openai.responses", "gpt-5.6", ttl30m, "30m"],
      ["openai.responses", "gpt-5.6", ttl12h, "12h"],
      ["openai.responses", "gpt-6-sol", ttl12h, "12h"],
      ["openai.responses", "gpt-6-sol", retention24h, undefined],
      ["openai.responses", "gpt-5.5-2026-04-23", retention24h, undefined],
      ["openai.responses", "my-deployment", retention24h, undefined],
      ["openai.responses", "gpt-7-unlisted", retention24h, undefined],
      ["openai.responses", "gpt-5.5", {}, undefined],
      ["openai.responses", "gpt-5.5", undefined, undefined],
      ["openai.responses", "gpt-5.5", { openai: { promptCacheRetention: "forever" } }, undefined],
      ["openai.responses", "gpt-5.6", { openai: { promptCacheOptions: { ttl: "7d" } } }, undefined],
      [
        "openai.responses",
        "gpt-6-sol",
        { openai: { promptCacheOptions: { ttl: "30m" }, promptCacheRetention: "24h" } },
        "30m",
      ],
      ["openai.chat", "gpt-5.6", ttl30m, "30m"],
      ["openai.chat", "gpt-5.6", ttl12h, undefined],
      ["openai.chat", "gpt-6-sol", ttl12h, undefined],
      ["openai.chat", "gpt-5.5", retention24h, "24h"],
      ["codex.responses", "gpt-5-codex", retention24h, "24h"],
      ["codex.responses", "gpt-6-luna-fast", retention24h, undefined],
      ["codex.responses", "gpt-5-codex", { codex: { promptCacheRetention: "24h" } }, undefined],
      ["azure.responses", "gpt-5.5", { azure: { promptCacheRetention: "in_memory" } }, "5m"],
      ["azure.responses", "gpt-5.5", retention24h, "24h"],
      ["azure.responses", "gpt-5.5", { azure: {}, ...retention24h }, undefined],
      ["azure.chat", "gpt-5.5", { azure: {}, ...retention24h }, "24h"],
      [
        "azure.chat",
        "gpt-5.5",
        { azure: { promptCacheRetention: "in_memory" }, ...retention24h },
        "5m",
      ],
      ["anthropic.messages", "claude-sonnet-4-5", retention24h, undefined],
    ] as const;

    it.each(cases)("%s %s with %j gives %s", (provider, modelId, options, expected) => {
      return expect(ttl(sdkModel(provider, modelId), options)).resolves.toBe(expected);
    });

    it.each(cases.filter(([, , , expected]) => expected !== undefined))(
      "%s %s with %j is sent by the SDK",
      async (provider, modelId, options, expected) => {
        const [name = "", api] = provider.split(".");
        let body: Record<string, unknown> | undefined;
        const sdk = createOpenAI({
          apiKey: "test",
          name,
          fetch: async (_url, init) => {
            body = JSON.parse(String(init?.body)) as Record<string, unknown>;
            throw new Error("captured");
          },
        });
        const model = api === "chat" ? sdk.chat(modelId) : sdk.responses(modelId);
        await Promise.resolve(
          model.doGenerate({
            prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            providerOptions: options as Record<string, JsonObject>,
          }),
        ).catch(() => undefined);
        const sent =
          (body?.prompt_cache_options as { ttl?: string } | undefined)?.ttl ??
          { in_memory: "5m", "24h": "24h" }[String(body?.prompt_cache_retention)];
        expect(sent).toBe(expected);
      },
    );

    it.each([
      ["openai/gpt-5.5", retention24h, "24h"],
      ["openai/gpt-5.6", ttl30m, "30m"],
      ["openai/gpt-6-sol", retention24h, undefined],
      ["openai/gpt-5.5", undefined, undefined],
      ["google/gemini-3-pro", retention24h, undefined],
      ["azure/gpt-5.5", { azure: { promptCacheRetention: "24h" } }, undefined],
    ] as const)("Gateway model %s with %j gives %s", (modelId, options, expected) => {
      return expect(ttl(modelId, options)).resolves.toBe(expected);
    });

    it("stays off without the opt-in", async () => {
      const options = { openai: { promptCacheOptions: { ttl: "30m" } } };
      const model = sdkModel("openai.responses", "gpt-5.5");
      await expect(
        cacheAwareWaitTtl(target(other, false, model), options),
      ).resolves.toBeUndefined();
      await expect(
        cacheAwareWaitTtl({ model, profile: other, reference: { promptCache: {} } }, options),
      ).resolves.toBeUndefined();
      await expect(
        cacheAwareWaitTtl({ model, profile: other, reference: {} }, options),
      ).resolves.toBeUndefined();
    });

    it("announces the budget for each lifetime", () => {
      const budgets = {
        "5m": "240s",
        "30m": "1500s",
        "1h": "3000s",
        "12h": "36000s",
        "24h": "72000s",
      };
      for (const [ttl, seconds] of Object.entries(budgets)) {
        const note = announce(
          { historyState: {}, record: [createUserMessage("user", "hi")] },
          new Set(),
          promptCacheAnnouncement(ttl as keyof typeof budgets),
        );
        expect(JSON.stringify(note.record)).toContain(`~${ttl} from request start`);
        expect(JSON.stringify(note.record)).toContain(`<=${seconds}`);
      }
    });
  });

  it("emits user-scoped context announcements only when model prompt-cache state changes", () => {
    const turn1 = createUserMessage("user", "first");
    const off = announce(
      { historyState: {}, record: [turn1] },
      new Set([turn1]),
      promptCacheAnnouncement(undefined),
    );
    expect(off.record).toEqual([turn1]);
    expect(off.historyState).toEqual({});

    const on5m = announce(
      { historyState: off.historyState, record: [turn1] },
      new Set([turn1]),
      promptCacheAnnouncement("5m"),
    );
    expect(on5m.record).toHaveLength(2);
    expect(on5m.record[0]).toMatchObject({ kind: "context.state", role: "user" });
    expect(String(on5m.record[0]!.content)).toContain("5m");
    expect(String(on5m.record[0]!.content)).toContain("240s");
    expect(String(on5m.record[0]!.content)).not.toContain("eve__task_wait");
    expect(on5m.historyState.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY]).toBe("5m");

    const turn2 = createUserMessage("user", "second");
    const still5m = announce(
      { historyState: on5m.historyState, record: [...on5m.record, turn2] },
      new Set([turn2]),
      promptCacheAnnouncement("5m"),
    );
    expect(still5m.record).toHaveLength(3);

    const turn3 = createUserMessage("user", "third");
    const switched1h = announce(
      { historyState: still5m.historyState, record: [...still5m.record, turn3] },
      new Set([turn3]),
      promptCacheAnnouncement("1h"),
    );
    expect(switched1h.record).toHaveLength(5);
    expect(String(switched1h.record[3]!.content)).toContain("1h");
    expect(String(switched1h.record[3]!.content)).toContain("3000s");

    const turn4 = createUserMessage("user", "fourth");
    const switchedOff = announce(
      { historyState: switched1h.historyState, record: [...switched1h.record, turn4] },
      new Set([turn4]),
      promptCacheAnnouncement(undefined),
    );
    expect(switchedOff.record).toHaveLength(7);
    expect(String(switchedOff.record[5]!.content)).toContain("no longer uses the 1h wait budget");
    expect(switchedOff.historyState.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY]).toBe("");

    const turn5 = createUserMessage("user", "fifth");
    const staysOff = announce(
      { historyState: switchedOff.historyState, record: [...switchedOff.record, turn5] },
      new Set([turn5]),
      promptCacheAnnouncement(undefined),
    );
    expect(staysOff.record).toHaveLength(8);
  });

  it("inserts cache announcements into both string and text-part array call messages", async () => {
    const turn1 = createUserMessage("user", "first");
    const baseReq = { history: [turn1], historyState: {}, nonSystemMessages: [turn1] };

    const [unchangedMessages, unchangedReq] = await withPromptCacheAnnouncement(
      [{ content: [{ text: "first", type: "text" }], role: "user" }],
      [turn1],
      baseReq,
      target(gatewayAuto),
      { gateway: { caching: "none" } },
    );
    expect(unchangedMessages).toEqual([
      { content: [{ text: "first", type: "text" }], role: "user" },
    ]);
    expect(unchangedReq).toBe(baseReq);

    const [addedMessages, addedReq] = await withPromptCacheAnnouncement(
      [{ content: [{ text: "first", type: "text" }], role: "user" }],
      [turn1],
      baseReq,
      target(gatewayAuto),
      autoCaching,
    );
    expect(addedMessages).toHaveLength(2);
    expect(String(addedMessages[0]!.content)).toContain("240s");
    expect(addedMessages[1]).toEqual({
      content: [{ text: "first", type: "text" }],
      role: "user",
    });
    expect(addedReq.historyState.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY]).toBe("5m");
  });
});

describe("modelInstructions", () => {
  it("sends a lone string as it is without a cache profile", () => {
    expect(modelInstructions({ instructions: "rules", profile: other })).toBe("rules");
  });

  it("puts the 1-hour breakpoint on a lone string", () => {
    expect(
      modelInstructions({
        instructions: "rules",
        profile: direct("1h"),
      }),
    ).toEqual({ role: "system", content: "rules", providerOptions: marker("1h") });
  });

  it("puts the 5-minute breakpoint on a lone string for a direct 5-minute profile", () => {
    expect(
      modelInstructions({
        instructions: "rules",
        profile: direct("5m"),
      }),
    ).toEqual({ role: "system", content: "rules", providerOptions: marker("5m") });
  });

  it("marks the base alone and preserves subsequent blocks in order without flattening", () => {
    expect(
      modelInstructions({
        instructions: ["base", "", "own a", "own b"],
        profile: direct("1h"),
      }),
    ).toEqual([
      { role: "system", content: "base", providerOptions: marker("1h") },
      { role: "system", content: "own a" },
      { role: "system", content: "own b" },
    ]);
  });

  it("automatically marks the base block for direct Anthropic InstructionBlock[] input with a dynamic suffix", () => {
    const first = modelInstructions({
      instructions: [{ text: "base" }, { text: "turn 1 dynamic suffix" }],
      profile: direct("1h"),
    }) as SystemModelMessage[];
    const second = modelInstructions({
      instructions: [{ text: "base" }, { text: "turn 2 dynamic suffix" }],
      profile: direct("1h"),
    }) as SystemModelMessage[];
    expect(first).toEqual([
      { role: "system", content: "base", providerOptions: marker("1h") },
      { role: "system", content: "turn 1 dynamic suffix" },
    ]);
    expect(first[0]).toEqual(second[0]);
    expect(first[1]).not.toEqual(second[1]);
  });

  it("honors explicit cacheControl breakpoints exclusively without adding an automatic base marker", () => {
    expect(
      modelInstructions({
        instructions: [
          { text: "preamble" },
          { cacheControl: true, text: "stable prefix" },
          { text: "dynamic tail" },
        ],
        profile: direct("5m"),
      }),
    ).toEqual([
      { role: "system", content: "preamble" },
      { role: "system", content: "stable prefix", providerOptions: marker("5m") },
      { role: "system", content: "dynamic tail" },
    ]);

    expect(
      modelInstructions({
        instructions: [{ cacheControl: true, text: "stable prefix" }, { text: "dynamic tail" }],
        profile: other,
      }),
    ).toEqual([
      { role: "system", content: "stable prefix" },
      { role: "system", content: "dynamic tail" },
    ]);
  });

  it("gives sessions with different own parts the same marked base message", () => {
    const first = modelInstructions({
      instructions: ["base", "channel a"],
      profile: direct("5m"),
    }) as SystemModelMessage[];
    const second = modelInstructions({
      instructions: ["base", "user b", "tasks"],
      profile: direct("5m"),
    }) as SystemModelMessage[];
    expect(first[0]).toEqual(second[0]);
    expect(first[1]).not.toEqual(second[1]);
  });

  it("appends a retry's note after the own parts, following the marked base", () => {
    expect(
      modelInstructions({
        instructions: ["base", "own"],
        profile: direct("1h"),
        extraSystemNote: "note",
      }),
    ).toEqual([
      { role: "system", content: "base", providerOptions: marker("1h") },
      { role: "system", content: "own" },
      { role: "system", content: "note" },
    ]);
  });

  it("sends a note without own parts as the second message", () => {
    expect(
      modelInstructions({
        instructions: "base",
        profile: direct("1h"),
        extraSystemNote: "note",
      }),
    ).toEqual([
      { role: "system", content: "base", providerOptions: marker("1h") },
      { role: "system", content: "note" },
    ]);
  });

  it("sends own parts without a base as one unmarked message", () => {
    expect(modelInstructions({ instructions: ["", "own"], profile: direct("1h") })).toEqual({
      role: "system",
      content: "own",
    });
  });

  it("appends the note after base and own blocks in order without flattening on non-Anthropic profiles", () => {
    expect(
      modelInstructions({
        instructions: ["base", "own"],
        profile: other,
        extraSystemNote: "note",
      }),
    ).toEqual([
      { role: "system", content: "base" },
      { role: "system", content: "own" },
      { role: "system", content: "note" },
    ]);
  });

  it("sends nothing when every part is empty", () => {
    expect(modelInstructions({ instructions: "", profile: other })).toBeUndefined();
    expect(modelInstructions({ instructions: [], profile: other })).toBeUndefined();
    expect(modelInstructions({ instructions: [""], profile: direct("1h") })).toBeUndefined();
    expect(
      modelInstructions({
        instructions: [{ cacheControl: true, text: "" }, { text: "" }],
        profile: direct("1h"),
      }),
    ).toBeUndefined();
  });

  it("splits the base from the own parts on Gateway's automatic caching, with no marker", () => {
    expect(modelInstructions({ instructions: ["base", "own"], profile: gatewayAuto })).toEqual([
      { role: "system", content: "base" },
      { role: "system", content: "own" },
    ]);
  });

  it("sends a lone string as it is on Gateway's automatic caching", () => {
    expect(modelInstructions({ instructions: "rules", profile: gatewayAuto })).toBe("rules");
  });

  it("preserves logical block order for a Gateway model of another vendor", () => {
    expect(
      modelInstructions({
        instructions: ["base", "own"],
        profile: { anthropicCache: undefined, gateway: true, provider: "openai" },
      }),
    ).toEqual([
      { role: "system", content: "base" },
      { role: "system", content: "own" },
    ]);
  });
});

describe("withTrailingUserNote", () => {
  const assistantTail: readonly ModelMessage[] = [
    { role: "user", content: "Proceed" },
    { role: "assistant", content: "Working on it" },
  ];

  it("appends a transient continuation when a profile rejects assistant-final prompts", () => {
    const result = withTrailingUserNote(assistantTail, undefined, {
      rejectsAssistantFinalPrompt: true,
    });
    expect(result).toEqual([
      ...assistantTail,
      createFrameworkUserMessage("execution.continuation", CONTINUATION_MESSAGE),
    ]);
    expect(assistantTail).toHaveLength(2);
  });

  it("leaves assistant-final prompts unchanged when the profile allows them", () => {
    expect(
      withTrailingUserNote(assistantTail, undefined, { rejectsAssistantFinalPrompt: false }),
    ).toEqual(assistantTail);
  });

  it("prefers an explicit retry note over a synthetic continuation", () => {
    expect(
      withTrailingUserNote(assistantTail, "Retry once", { rejectsAssistantFinalPrompt: true }),
    ).toEqual([...assistantTail, createFrameworkUserMessage("execution.retry", "Retry once")]);
  });

  it("does not append a continuation when the prompt already ends on a user or tool message", () => {
    const userTail: readonly ModelMessage[] = [{ role: "user", content: "Hello" }];
    expect(
      withTrailingUserNote(userTail, undefined, { rejectsAssistantFinalPrompt: true }),
    ).toEqual(userTail);
  });

  it("inserts a synthetic assistant separator between tool results and real user input only when the profile needs it", () => {
    const toolResult: ModelMessage = {
      content: [
        {
          output: { type: "text", value: "ok" },
          toolCallId: "call_1",
          toolName: "lookup",
          type: "tool-result",
        },
      ],
      role: "tool",
    };
    const contextNote = createFrameworkUserMessage("context.instruction", "Context");
    const userMsg: ModelMessage = { content: "Any update?", role: "user" };

    expect(
      withToolResultBoundary([toolResult, contextNote, userMsg], {
        rejectsAssistantFinalPrompt: true,
      }),
    ).toEqual([
      toolResult,
      { content: TOOL_RESULT_BOUNDARY, role: "assistant" },
      contextNote,
      userMsg,
    ]);

    expect(
      withToolResultBoundary([toolResult, userMsg], {
        rejectsAssistantFinalPrompt: false,
      }),
    ).toEqual([toolResult, userMsg]);

    expect(
      withToolResultBoundary([toolResult, createFrameworkUserMessage("context.state", "State")], {
        rejectsAssistantFinalPrompt: true,
      }),
    ).toEqual([toolResult, createFrameworkUserMessage("context.state", "State")]);

    const literalEllipsis: ModelMessage = { content: TOOL_RESULT_BOUNDARY, role: "assistant" };
    expect(
      withToolResultBoundary([toolResult, literalEllipsis, userMsg], {
        rejectsAssistantFinalPrompt: true,
      }),
    ).toEqual([toolResult, literalEllipsis, userMsg]);
  });

  it("relocates tool-result files to a user message when filesOutsideToolResults is set", () => {
    const messages: readonly ModelMessage[] = [
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                {
                  data: { data: "iVBORw0KGgo=", type: "data" },
                  filename: "chart.png",
                  mediaType: "image/png",
                  type: "file",
                },
              ],
            },
            toolCallId: "call_1",
            toolName: "render",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];
    const encoded = withTrailingUserNote(messages, undefined, {
      filesOutsideToolResults: true,
      rejectsAssistantFinalPrompt: false,
    });
    expect(encoded.map((m) => m.role)).toEqual(["tool", "user"]);
  });
});
