import type { ModelMessage, SystemModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { modelSnapshotOf } from "#definitions/harness/stack.js";
import { announce } from "#definitions/messages.js";
import {
  cacheAwareWaitTtl,
  PROMPT_CACHE_ANNOUNCEMENT_KEY,
  promptCacheAnnouncement,
} from "#execution/core/cache-aware-waits.js";
import {
  CONTINUATION_MESSAGE,
  createFrameworkUserMessage,
  createUserMessage,
  TOOL_RESULT_BOUNDARY,
} from "#harness/messages.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { createKernel } from "#execution/core/kernel-host.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import {
  modelInstructions,
  prepareStepRequest,
  withToolResultBoundary,
  withTrailingUserNote,
} from "./request.js";

const other = { anthropicCache: undefined, gateway: false, provider: "openai" } as const;
const gatewayAuto = { anthropicCache: undefined, gateway: true, provider: "anthropic" } as const;
const direct = (ttl: "5m" | "1h") =>
  ({ anthropicCache: { ttl }, gateway: false, provider: "anthropic" }) as const;

const snapshot = (
  profile: {
    readonly anthropicCache: { readonly ttl: "5m" | "1h" } | undefined;
    readonly gateway: boolean;
    readonly provider: string;
  },
  enabled?: boolean,
) =>
  modelSnapshotOf(
    {
      id: `${profile.provider}/model`,
      ...(enabled !== undefined && { experimentalCacheAwareWaits: enabled }),
    },
    { provider: profile.gateway ? "gateway.language-model" : profile.provider },
    profile,
  )!;

const announcementMap = (ttl: "5m" | "1h" | undefined) => {
  const { key, ...entry } = promptCacheAnnouncement(ttl);
  return { [key]: entry };
};

const marker = (ttl: "5m" | "1h") => ({
  anthropic: { cacheControl: { type: "ephemeral", ...(ttl === "1h" && { ttl }) } },
  bedrock: { cachePoint: { type: "default", ...(ttl === "1h" && { ttl }) } },
});

const autoCaching = { gateway: { caching: "auto" } };

describe("cache-aware waits", () => {
  it("disables announcements without a supported cache and preserves experimentalCacheAwareWaits on modelSnapshotOf", () => {
    for (const [model, options] of [
      [snapshot(other), autoCaching],
      [snapshot({ ...gatewayAuto, provider: "vercel" }), autoCaching],
    ] as const) {
      expect(cacheAwareWaitTtl(model, options)).toBeUndefined();
    }
    expect(snapshot(gatewayAuto).promptCache?.experimentalCacheAwareWaits).toBeUndefined();
    expect(snapshot(gatewayAuto, false).promptCache?.experimentalCacheAwareWaits).toBeUndefined();
    expect(snapshot(gatewayAuto, true).promptCache?.experimentalCacheAwareWaits).toBe(true);
  });

  it("disables announcements on Gateway unless automatic caching is active", () => {
    for (const options of [
      undefined,
      {},
      { gateway: {} },
      { gateway: { caching: false } },
      { gateway: { caching: "none" } },
      { gateway: { caching: "other" } },
    ]) {
      expect(cacheAwareWaitTtl(snapshot(gatewayAuto), options)).toBeUndefined();
    }
  });

  it("resolves effective TTL for Gateway auto and direct Anthropic caches", () => {
    expect(cacheAwareWaitTtl(snapshot(gatewayAuto), autoCaching)).toBe("5m");
    expect(cacheAwareWaitTtl(snapshot(direct("5m")), undefined)).toBe("5m");
    expect(cacheAwareWaitTtl(snapshot(direct("1h")), undefined)).toBe("1h");
    expect(
      cacheAwareWaitTtl(
        snapshot({ anthropicCache: { ttl: "1h" }, gateway: true, provider: "anthropic" }),
        undefined,
      ),
    ).toBe("1h");
  });

  it("emits user-scoped context announcements only when model prompt-cache state changes", () => {
    const turn1 = createUserMessage("user", "first");
    const off = announce(
      { historyState: {}, record: [turn1] },
      new Set([turn1]),
      announcementMap(undefined),
    );
    expect(off.record).toEqual([turn1]);
    expect(off.historyState).toEqual({});

    const on5m = announce(
      { historyState: off.historyState, record: [turn1] },
      new Set([turn1]),
      announcementMap("5m"),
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
      announcementMap("5m"),
    );
    expect(still5m.record).toHaveLength(3);

    const turn3 = createUserMessage("user", "third");
    const switched1h = announce(
      { historyState: still5m.historyState, record: [...still5m.record, turn3] },
      new Set([turn3]),
      announcementMap("1h"),
    );
    expect(switched1h.record).toHaveLength(5);
    expect(String(switched1h.record[3]!.content)).toContain("1h");
    expect(String(switched1h.record[3]!.content)).toContain("3000s");

    const turn4 = createUserMessage("user", "fourth");
    const switchedOff = announce(
      { historyState: switched1h.historyState, record: [...switched1h.record, turn4] },
      new Set([turn4]),
      announcementMap(undefined),
    );
    expect(switchedOff.record).toHaveLength(7);
    expect(String(switchedOff.record[5]!.content)).toContain("no longer uses the 1h wait budget");
    expect(switchedOff.historyState.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY]).toBe("");

    const turn5 = createUserMessage("user", "fifth");
    const staysOff = announce(
      { historyState: switchedOff.historyState, record: [...switchedOff.record, turn5] },
      new Set([turn5]),
      announcementMap(undefined),
    );
    expect(staysOff.record).toHaveLength(8);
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
    ).toEqual({
      content: "stable prefix\n\ndynamic tail",
      role: "system",
    });
  });

  it("keeps multi-block instructions split with selective cacheControl breakpoints on Anthropic and Bedrock", () => {
    const blocks = [
      { cacheControl: true as const, text: "basePrompt" },
      { text: "<global-rules>" },
      { text: "<fx-turn-context>" },
    ];
    for (const profile of [
      direct("5m"),
      { anthropicCache: { ttl: "5m" as const }, gateway: false, provider: "bedrock" },
      { anthropicCache: { ttl: "1h" as const }, gateway: true, provider: "anthropic" },
    ]) {
      expect(modelInstructions({ instructions: blocks, profile })).toEqual([
        {
          content: "basePrompt",
          providerOptions: marker(profile.anthropicCache.ttl),
          role: "system",
        },
        { content: "<global-rules>", role: "system" },
        { content: "<fx-turn-context>", role: "system" },
      ]);
    }
  });

  it("coalesces multi-block instructions into one system message on Gemini, OpenAI, xAI, generic V3, and when caching is disabled", () => {
    const blocks = [
      { cacheControl: true as const, text: "basePrompt" },
      { text: "<global-rules>" },
      { text: "<fx-turn-context>" },
    ];
    for (const profile of [
      { anthropicCache: undefined, gateway: false, provider: "google" },
      { anthropicCache: undefined, gateway: true, provider: "google" },
      { anthropicCache: undefined, gateway: false, provider: "openai" },
      { anthropicCache: undefined, gateway: true, provider: "openai" },
      { anthropicCache: undefined, gateway: false, provider: "xai" },
      { anthropicCache: undefined, gateway: false, provider: "custom-v3" },
    ]) {
      expect(modelInstructions({ instructions: blocks, profile })).toEqual({
        content: "basePrompt\n\n<global-rules>\n\n<fx-turn-context>",
        role: "system",
      });
    }
    expect(
      modelInstructions({ disableCache: true, instructions: blocks, profile: direct("5m") }),
    ).toEqual({
      content: "basePrompt\n\n<global-rules>\n\n<fx-turn-context>",
      role: "system",
    });
    expect(
      modelInstructions({ disableCache: true, instructions: blocks, profile: gatewayAuto }),
    ).toEqual({
      content: "basePrompt\n\n<global-rules>\n\n<fx-turn-context>",
      role: "system",
    });
  });

  it("coalesces multi-block instructions end-to-end on Gemini and when promptCache mode is off", async () => {
    const gemini = createScriptedModel(["Done."], {
      modelId: "gemini-2.5-pro",
      provider: "google.generative-ai",
    });
    const geminiSession = createCoreSession({
      agent: {
        harness: defineHarness({
          instructions: () => [
            { cacheControl: true, text: "basePrompt" },
            { text: "<global-rules>" },
            { text: "<fx-turn-context>" },
          ],
        }),
        model: gemini.model,
      },
      storage: memory(),
    });
    await geminiSession.send("Hi.");
    expect(gemini.calls[0]?.prompt.filter((m) => m.role === "system")).toEqual([
      { content: "basePrompt\n\n<global-rules>\n\n<fx-turn-context>", role: "system" },
    ]);

    const anthropicOff = createScriptedModel(["Done."], {
      modelId: "claude-sonnet-4-5",
      provider: "anthropic.messages",
    });
    const anthropicOffSession = createCoreSession({
      agent: {
        harness: defineHarness({
          instructions: () => [
            { cacheControl: true, text: "basePrompt" },
            { text: "<global-rules>" },
            { text: "<fx-turn-context>" },
          ],
          request: async (_ctx, below) => ({
            ...(await below()),
            promptCache: { mode: "off" },
          }),
        }),
        model: anthropicOff.model,
      },
      storage: memory(),
    });
    await anthropicOffSession.send("Hi.");
    expect(anthropicOff.calls[0]?.prompt.filter((m) => m.role === "system")).toEqual([
      { content: "basePrompt\n\n<global-rules>\n\n<fx-turn-context>", role: "system" },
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

  it("coalesces base, own blocks, and note in order on non-Anthropic profiles", () => {
    expect(
      modelInstructions({
        instructions: ["base", "own"],
        profile: other,
        extraSystemNote: "note",
      }),
    ).toEqual({
      content: "base\n\nown\n\nnote",
      role: "system",
    });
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

  it("coalesces blocks in order for a Gateway model of another vendor", () => {
    expect(
      modelInstructions({
        instructions: ["base", "own"],
        profile: { anthropicCache: undefined, gateway: true, provider: "openai" },
      }),
    ).toEqual({
      content: "base\n\nown",
      role: "system",
    });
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

describe("disabled provider tool option stripping", () => {
  it("strips web_search_call.action.sources when a user request hook removes web_search, even with extends: false", async () => {
    for (const extend of [undefined, false] as const) {
      const scripted = createScriptedModel(["Done."]);
      const baseHarness = defineHarness({
        request: async (_ctx, below) => {
          const req = await below();
          const { web_search: _dropped, ...tools } = req.tools;
          return {
            ...req,
            providerOptions: {
              ...req.providerOptions,
              openai: {
                include: ["web_search_call.action.sources", "reasoning.encrypted_content"],
              },
            },
            tools,
          };
        },
      });
      const session = createCoreSession({
        agent: {
          harness: extend === false ? { replace: baseHarness } : baseHarness,
          model: scripted.model,
          tools: {
            web_search: defineTool({
              description: "Search the web.",
              execute: async () => "ok",
              inputSchema: { properties: {}, type: "object" },
            }),
          },
        },
        storage: memory(),
      });
      await session.send("Search please.");
      const openai = scripted.calls[0]?.providerOptions?.openai as
        | { readonly include?: readonly string[] }
        | undefined;
      expect(openai?.include).toEqual(["reasoning.encrypted_content"]);
    }
  });
});

describe("Gateway auto-caching single ownership", () => {
  const gatewayModelOptions = {
    modelId: "anthropic/claude-sonnet-4-5",
    provider: "gateway.language-model",
  } as const;

  it("injects Gateway auto-caching under defaultPromptCacheHarness, omits it under extends: false, and respects outer request stripping", async () => {
    const defaultScripted = createScriptedModel(["Done."], gatewayModelOptions);
    const defaultSession = createCoreSession({
      agent: { model: defaultScripted.model },
      storage: memory(),
    });
    await defaultSession.send("Hello.");
    expect(defaultScripted.calls[0]?.providerOptions?.gateway).toMatchObject({
      cacheAnchorMessageIndex: 0,
      caching: "auto",
    });

    const nakedScripted = createScriptedModel(["Done."], gatewayModelOptions);
    const nakedSession = createCoreSession({
      agent: {
        harness: false,
        model: nakedScripted.model,
      },
      storage: memory(),
    });
    await nakedSession.send("Hello.");
    const nakedGateway = nakedScripted.calls[0]?.providerOptions?.gateway as
      | Readonly<Record<string, unknown>>
      | undefined;
    expect(nakedGateway?.caching).toBeUndefined();
    expect(nakedGateway?.cacheAnchorMessageIndex).toBeUndefined();
    expect(nakedGateway?.sessionId).toEqual(expect.any(String));

    const strippedScripted = createScriptedModel(["Done."], gatewayModelOptions);
    const strippedSession = createCoreSession({
      agent: {
        harness: defineHarness({
          request: async (_ctx, below) => {
            const { promptCache: _droppedPromptCache, ...req } = await below();
            return req;
          },
        }),
        model: strippedScripted.model,
      },
      storage: memory(),
    });
    await strippedSession.send("Hello.");
    const strippedGateway = strippedScripted.calls[0]?.providerOptions?.gateway as
      | Readonly<Record<string, unknown>>
      | undefined;
    expect(strippedGateway?.caching).toBeUndefined();
    expect(strippedGateway?.cacheAnchorMessageIndex).toBeUndefined();
  });

  it("keeps direct Anthropic wire cache breakpoints and direct OpenAI promptCacheKey under extends: false", async () => {
    const anthropicScripted = createScriptedModel(["Done."], {
      modelId: "claude-sonnet-4-5",
      provider: "anthropic.messages",
    });
    const anthropicSession = createCoreSession({
      agent: {
        harness: false,
        instructions: "System rules.",
        model: anthropicScripted.model,
      },
      storage: memory(),
    });
    await anthropicSession.send("Hello.");
    expect(anthropicScripted.calls[0]?.prompt[0]?.providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
      bedrock: { cachePoint: { type: "default" } },
    });

    const openaiScripted = createScriptedModel(["Done."], {
      modelId: "gpt-5",
      provider: "openai.chat",
    });
    const openaiSession = createCoreSession({
      agent: {
        harness: false,
        model: openaiScripted.model,
      },
      storage: memory(),
    });
    await openaiSession.send("Hello.");
    expect(openaiScripted.calls[0]?.providerOptions).toEqual({
      openai: { promptCacheKey: expect.any(String) },
    });
  });
});

describe("fallback target identity", () => {
  it("binds warnUnreadable and usage model attributes to the fallback model on call-stage switch", async () => {
    const primary = createScriptedModel([{ error: new Error("primary unavailable") }], {
      modelId: "openai/gpt-5",
      provider: "gateway.language-model",
    });
    const fallback = createScriptedModel(["Recovered on fallback."], {
      modelId: "anthropic/claude-sonnet-4-5",
      provider: "gateway.language-model",
    });
    const warnedModels: string[] = [];
    const recordedAttributes: Record<string, unknown>[] = [];
    const agent = createCoreAgent({
      harness: defineHarness({
        call: async (_ctx, below) => {
          try {
            return await below();
          } catch {
            return await below({ model: fallback.model });
          }
        },
      }),
      model: primary.model,
    });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "fallback-target-identity");
    const step = createKernel({
      ctx,
      harness: agent.harness,
      hostPorts: {
        provider: {
          nativeCompaction: {
            nativeFor: () => undefined,
            prepareNative: (_profile, req) => ({
              messages: [...req.messages],
              providerOptions: req.providerOptions,
            }),
            warnUnreadable: (_profile, _messages, identity) => {
              warnedModels.push(identity.modelId);
              return undefined;
            },
          },
        },
      },
      resolveModel: agent.resolveModel,
      setAttributes: async (attrs) => {
        recordedAttributes.push(attrs);
      },
    });
    const result = await contextStorage.run(ctx, () =>
      step(
        {
          compaction: {},
          continuationToken: "test:fallback",
          history: [],
          sessionId: "fallback-target-identity",
        },
        { message: "Hi." },
      ),
    );

    expect(result.outcome).toEqual({
      kind: "settled",
      turn: { output: "Recovered on fallback." },
    });
    expect(warnedModels).toEqual(["openai/gpt-5", "anthropic/claude-sonnet-4-5"]);
    expect(recordedAttributes.at(-1)?.["$eve.model"]).toBe("gateway/anthropic/claude-sonnet-4-5");
  });

  it("requests summarized adaptive Claude thinking only for adaptive-capable gateway Anthropic models", async () => {
    const { resolveBaseModelProfile } = await import("#execution/model-port/prompt-cache.js");
    const baseSession = {
      compaction: {},
      continuationToken: "test:think",
      history: [],
      sessionId: "s-think",
    };

    for (const adaptiveId of [
      "anthropic/claude-opus-4-6",
      "anthropic/claude-sonnet-4-6",
      "anthropic/claude-opus-4.6",
      "anthropic/claude-sonnet-5-5",
    ]) {
      const profile = resolveBaseModelProfile(adaptiveId);
      expect(profile.anthropicAdaptiveThinking).toBe(true);
      const result = prepareStepRequest({
        messages: [],
        profile,
        reasoning: "low",
        session: baseSession,
      });
      expect(result.providerOptions?.anthropic).toEqual({
        thinking: { display: "summarized", type: "adaptive" },
      });
    }

    for (const budgetOnlyId of [
      "anthropic/claude-sonnet-4-5",
      "anthropic/claude-haiku-4-5",
      "anthropic/claude-opus-4-1",
      "anthropic/claude-sonnet-4-20250514",
      "anthropic/claude-opus-4-20250514",
      "anthropic/claude-sonnet-4-5-20250929",
      "anthropic/claude-3-haiku-20240307",
      "openai/gpt-5",
    ]) {
      const profile = resolveBaseModelProfile(budgetOnlyId);
      expect(profile.anthropicAdaptiveThinking).toBe(false);
      const result = prepareStepRequest({
        messages: [],
        profile,
        reasoning: "high",
        session: baseSession,
      });
      expect(result.providerOptions?.anthropic).toBeUndefined();
    }

    const adaptiveProfile = resolveBaseModelProfile("anthropic/claude-sonnet-4-6");
    const explicit = prepareStepRequest({
      messages: [],
      profile: adaptiveProfile,
      providerOptions: { anthropic: { thinking: { budgetTokens: 1024, type: "enabled" } } },
      reasoning: "high",
      session: baseSession,
    });
    expect(explicit.providerOptions?.anthropic).toEqual({
      thinking: { budgetTokens: 1024, type: "enabled" },
    });

    const disabled = prepareStepRequest({
      messages: [],
      profile: adaptiveProfile,
      reasoning: "none",
      session: baseSession,
    });
    expect(disabled.providerOptions?.anthropic).toBeUndefined();
  });

  it("uses harness call-stage effectiveReasoning when injecting summarized adaptive thinking", async () => {
    const adaptiveGatewayOptions = {
      modelId: "anthropic/claude-sonnet-4-6",
      provider: "gateway.language-model",
    } as const;
    const suppressedModel = createScriptedModel(["Done."], adaptiveGatewayOptions);
    const suppressed = createCoreSession({
      agent: {
        harness: defineHarness({
          call: async (_ctx, below) => await below({ reasoning: "none" }),
        }),
        model: suppressedModel.model,
        reasoning: "high",
      },
      storage: memory(),
    });
    await suppressed.send("First");

    const enabledModel = createScriptedModel(["Done."], adaptiveGatewayOptions);
    const enabled = createCoreSession({
      agent: {
        harness: defineHarness({
          call: async (_ctx, below) => await below({ reasoning: "low" }),
        }),
        model: enabledModel.model,
        reasoning: "none",
      },
      storage: memory(),
    });
    await enabled.send("Second");

    expect(
      (
        suppressedModel.calls[0]?.providerOptions?.anthropic as
          | { readonly thinking?: unknown }
          | undefined
      )?.thinking,
    ).toBeUndefined();
    expect(
      (
        enabledModel.calls[0]?.providerOptions?.anthropic as
          | { readonly thinking?: unknown }
          | undefined
      )?.thinking,
    ).toEqual({ display: "summarized", type: "adaptive" });
  });
});
