import { asSchema, jsonSchema } from "ai";
import type { ModelMessage, SystemModelMessage, ToolSet } from "ai";
import { describe, expect, it } from "vitest";
import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { toModelSchema } from "#tools/schema.js";
import { taskWaitTool } from "#tools/provided/task-wait.js";

import {
  CONTINUATION_MESSAGE,
  createFrameworkUserMessage,
  TOOL_RESULT_BOUNDARY,
} from "#harness/messages.js";
import {
  modelInstructions,
  withCacheAwareWait,
  withToolResultBoundary,
  withTrailingUserNote,
} from "./request.js";

const other = { anthropicCache: undefined, gateway: false, provider: "openai" } as const;
const gatewayAuto = { anthropicCache: undefined, gateway: true, provider: "anthropic" } as const;
const direct = (ttl: "5m" | "1h") =>
  ({ anthropicCache: { ttl }, gateway: false, provider: "anthropic" }) as const;

const waitTool: ToolSet = {
  [TASK_WAIT_TOOL_NAME]: {
    description: "wait",
    inputSchema: toModelSchema(taskWaitTool.inputSchema, "input"),
  },
};
const target = (
  profile: Parameters<typeof withCacheAwareWait>[0]["profile"],
  enabled: boolean | undefined = true,
) => ({ profile, reference: { promptCache: { experimentalCacheAwareWaits: enabled } } });
const waitSchema = async (tools: ToolSet) => {
  const wait = tools[TASK_WAIT_TOOL_NAME];
  if (wait === undefined) throw new Error("no wait tool");
  return await asSchema(wait.inputSchema).jsonSchema;
};
const validated = async (tools: ToolSet) => {
  const validate = asSchema(tools[TASK_WAIT_TOOL_NAME]!.inputSchema).validate;
  if (validate === undefined) throw new Error("no validate");
  return async (value: unknown): Promise<{ success: boolean; value?: unknown }> => {
    const result = await validate(value);
    return result.success ? { success: true, value: result.value } : { success: false };
  };
};

const marker = (ttl: "5m" | "1h") => ({
  anthropic: { cacheControl: { type: "ephemeral", ...(ttl === "1h" && { ttl }) } },
  bedrock: { cachePoint: { type: "default", ...(ttl === "1h" && { ttl }) } },
});

const autoCaching = { gateway: { caching: "auto" } };

describe("cache-aware waits", () => {
  it("leaves the tools alone without a supported cache, the opt-in or a wait tool", () => {
    for (const [t, options, tools] of [
      [target(other), autoCaching, waitTool],
      [{ profile: gatewayAuto, reference: {} }, autoCaching, waitTool],
      [target(gatewayAuto, false), autoCaching, waitTool],
      [target({ ...gatewayAuto, provider: "vercel" }), autoCaching, waitTool],
      [target(gatewayAuto), autoCaching, {}],
    ] as const) {
      expect(withCacheAwareWait(t, options, tools)).toBe(tools);
    }
  });
  it("leaves a Gateway request alone unless the options sent ask for automatic caching", () => {
    for (const options of [
      undefined,
      {},
      { gateway: {} },
      { gateway: { caching: "none" } },
      { gateway: { caching: "other" } },
    ]) {
      expect(withCacheAwareWait(target(gatewayAuto), options, waitTool)).toBe(waitTool);
    }
  });
  it("caps the wait at the cache budget and keeps the rest of the schema", async () => {
    for (const profile of [gatewayAuto, direct("5m"), direct("1h")]) {
      const budget = profile.anthropicCache?.ttl === "1h" ? 3000 : 240;
      const tools = withCacheAwareWait(target(profile), autoCaching, waitTool);
      const validate = await validated(tools);
      expect(await validate({ timeoutSeconds: 540 })).toEqual({
        success: true,
        value: { timeoutSeconds: Math.min(540, budget) },
      });
      expect(await validate({ timeoutSeconds: 60 })).toEqual({
        success: true,
        value: { timeoutSeconds: 60 },
      });
      expect(await validate({})).toEqual({
        success: true,
        value: { timeoutSeconds: Math.min(1800, budget) },
      });
      expect(await waitSchema(tools)).toMatchObject({
        additionalProperties: false,
        properties: { timeoutSeconds: { minimum: 1, type: "integer" } },
        type: "object",
      });
    }
  });
  it("passes the capped input through the tool's own validation", async () => {
    const own: ToolSet = {
      [TASK_WAIT_TOOL_NAME]: {
        description: "wait",
        inputSchema: jsonSchema(
          { type: "object" },
          {
            validate: (v) =>
              typeof (v as { timeoutSeconds?: unknown }).timeoutSeconds === "number"
                ? { success: true, value: v as never }
                : { success: false, error: new Error("not a number") },
          },
        ),
      },
    };
    const validate = await validated(withCacheAwareWait(target(gatewayAuto), autoCaching, own));
    expect(await validate({ timeoutSeconds: 540 })).toEqual({
      success: true,
      value: { timeoutSeconds: 240 },
    });
    expect((await validate({ timeoutSeconds: "soon" })).success).toBe(false);
  });
  it("caps a direct Anthropic cache whatever the Gateway options say", async () => {
    const validate = await validated(withCacheAwareWait(target(direct("1h")), undefined, waitTool));
    expect((await validate({ timeoutSeconds: 9999 })).value).toEqual({ timeoutSeconds: 3000 });
    expect((await validate({ timeoutSeconds: 2000 })).value).toEqual({ timeoutSeconds: 2000 });
    expect((await validate({})).value).toEqual({ timeoutSeconds: 1800 });
  });
  it("rejects what the wait schema rejects instead of capping it into a valid wait", async () => {
    for (const profile of [gatewayAuto, direct("1h")]) {
      const validate = await validated(withCacheAwareWait(target(profile), autoCaching, waitTool));
      for (const bad of [
        [],
        null,
        undefined,
        "soon",
        { timeoutSeconds: 240.5 },
        { timeoutSeconds: 0 },
        { timeoutSeconds: "9" },
        { extra: 1 },
      ]) {
        expect(await validate(bad), JSON.stringify(bad)).toEqual({ success: false });
      }
    }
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
