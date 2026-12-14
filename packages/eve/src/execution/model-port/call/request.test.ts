import type { ModelMessage, SystemModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import { CONTINUATION_MESSAGE, createFrameworkUserMessage } from "#harness/messages.js";
import { cacheWaitGuidance, modelInstructions, withTrailingUserNote } from "./request.js";

const other = { anthropicCache: undefined, gateway: false, provider: "openai" } as const;
const gatewayAuto = { anthropicCache: undefined, gateway: true, provider: "anthropic" } as const;
const direct = (ttl: "5m" | "1h") =>
  ({ anthropicCache: { ttl }, gateway: false, provider: "anthropic" }) as const;

const marker = (ttl: "5m" | "1h") => ({
  anthropic: { cacheControl: { type: "ephemeral", ...(ttl === "1h" && { ttl }) } },
  bedrock: { cachePoint: { type: "default", ...(ttl === "1h" && { ttl }) } },
});

describe("cache-aware waits", () => {
  it("does not advertise an unsupported, disabled or unknown cache, or a missing wait tool", () => {
    expect(cacheWaitGuidance(other, true, undefined, true)).toBeUndefined();
    expect(cacheWaitGuidance(gatewayAuto, undefined, undefined, true)).toBeUndefined();
    expect(cacheWaitGuidance(gatewayAuto, false, undefined, true)).toBeUndefined();
    expect(
      cacheWaitGuidance(gatewayAuto, true, { gateway: { caching: "off" } }, true),
    ).toBeUndefined();
    expect(
      cacheWaitGuidance({ ...gatewayAuto, provider: "vercel" }, true, undefined, true),
    ).toBeUndefined();
    expect(cacheWaitGuidance(gatewayAuto, true, undefined, false)).toBeUndefined();
  });
  it("preserves the base breakpoint and derives a stable wait budget from the model", () => {
    for (const profile of [gatewayAuto, direct("5m"), direct("1h")]) {
      const waitGuidance = cacheWaitGuidance(profile, true, undefined, true);
      expect(waitGuidance).toContain(
        profile.anthropicCache?.ttl === "1h" ? "timeoutSeconds=3000" : "timeoutSeconds=240",
      );
      const instructions = ["base", "own"];
      const original = modelInstructions({ instructions, profile }) as SystemModelMessage[];
      const guided = modelInstructions({
        instructions,
        profile,
        waitGuidance,
        extraSystemNote: "retry",
      }) as SystemModelMessage[];
      expect(guided[0]).toEqual(original[0]);
      expect(guided[1]?.content).toEqual(`own\n\n${waitGuidance}\n\nretry`);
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

  it("marks the base alone and sends the own parts after it unmarked", () => {
    expect(
      modelInstructions({
        instructions: ["base", "", "own a", "own b"],
        profile: direct("1h"),
      }),
    ).toEqual([
      { role: "system", content: "base", providerOptions: marker("1h") },
      { role: "system", content: "own a\n\nown b" },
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
      { role: "system", content: "own\n\nnote" },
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

  it("appends the note after base and own parts so the cached system prefix stays stable", () => {
    expect(
      modelInstructions({
        instructions: ["base", "own"],
        profile: other,
        extraSystemNote: "note",
      }),
    ).toEqual({ role: "system", content: "base\n\nown\n\nnote" });
  });

  it("sends nothing when every part is empty", () => {
    expect(modelInstructions({ instructions: [], profile: other })).toBeUndefined();
    expect(modelInstructions({ instructions: [""], profile: direct("1h") })).toBeUndefined();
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

  it("keeps one message for a Gateway model of another vendor", () => {
    expect(
      modelInstructions({
        instructions: ["base", "own"],
        profile: { anthropicCache: undefined, gateway: true, provider: "openai" },
      }),
    ).toEqual({ role: "system", content: "base\n\nown" });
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
});
