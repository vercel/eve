import { describe, expect, it } from "vitest";

import {
  normalizeAgentDefinition,
  normalizeInstructionsDefinition,
  normalizeScheduleDefinition,
} from "#internal/authored-definition/core.js";
import { defineDynamic } from "#dynamic/definition.js";
import { defineHarness } from "#public/experimental/harness/index.js";

const FAILURE_MESSAGE = "Expected the agent config to match the public eve shape.";

describe("normalizeAgentDefinition", () => {
  it("normalizes agent tool visibility", () => {
    expect(
      normalizeAgentDefinition({ model: "openai/gpt-5.5", tool: false }, FAILURE_MESSAGE).tool,
    ).toBe(false);
    expect(() =>
      normalizeAgentDefinition({ model: "openai/gpt-5.5", tool: "no" }, FAILURE_MESSAGE),
    ).toThrow(FAILURE_MESSAGE);
  });

  it("accepts provider-agnostic reasoning effort", () => {
    const definition = normalizeAgentDefinition(
      {
        model: "openai/gpt-5.5",
        reasoning: "high",
      },
      FAILURE_MESSAGE,
    );

    expect(definition.reasoning).toBe("high");
  });

  it("accepts a dynamic model field beside static fields", () => {
    const model = defineDynamic(() => "openai/gpt-5.5-mini");
    const definition = normalizeAgentDefinition({ defaultTools: false, model }, FAILURE_MESSAGE);

    expect(definition.defaultTools).toBe(false);
    expect(definition.model).toBe(model);
  });

  it("rejects a dynamic agent.ts, pointing at the dynamic model field", () => {
    expect(() =>
      normalizeAgentDefinition(
        defineDynamic(() => ({ model: "openai/gpt-5.5-mini" })),
        FAILURE_MESSAGE,
      ),
    ).toThrow(/make the model field dynamic/);
  });

  it("rejects model settings beside a dynamic model", () => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: defineDynamic(() => "openai/gpt-5.5-mini"),
          modelContextWindowTokens: 128_000,
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(/returns its "modelContextWindowTokens" and "modelOptions" with the model/);
  });

  it("rejects keys beside a dynamic model's function", () => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: {
            ...defineDynamic(() => "openai/gpt-5.5-mini"),
            reasoning: "high",
          },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(/takes only a function; unknown key\(s\): reasoning/);
  });

  it("rejects a dynamic compaction model", () => {
    expect(() =>
      normalizeAgentDefinition(
        {
          compaction: {
            model: defineDynamic(() => "openai/gpt-5.5-mini"),
          },
          model: "openai/gpt-5.5",
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow('"compaction.model" does not support defineDynamic');
  });

  it("accepts Anthropic prompt cache options", () => {
    const definition = normalizeAgentDefinition(
      { model: "openai/gpt-5.5", modelOptions: { promptCache: { anthropic: { ttl: "1h" } } } },
      FAILURE_MESSAGE,
    );

    expect(definition.modelOptions).toEqual({ promptCache: { anthropic: { ttl: "1h" } } });
  });

  it("validates the independent cache-aware waits opt-in", () => {
    const config = (experimentalCacheAwareWaits: unknown) =>
      normalizeAgentDefinition(
        {
          model: "anthropic/claude-sonnet-4-5",
          modelOptions: { experimentalCacheAwareWaits },
        },
        FAILURE_MESSAGE,
      );
    expect(config(true).modelOptions).toEqual({ experimentalCacheAwareWaits: true });
    expect(() => config("true")).toThrow("experimentalCacheAwareWaits");
  });

  it("rejects an unsupported Anthropic prompt cache TTL", () => {
    expect(() =>
      normalizeAgentDefinition(
        { model: "openai/gpt-5.5", modelOptions: { promptCache: { anthropic: { ttl: "24h" } } } },
        FAILURE_MESSAGE,
      ),
    ).toThrow('"modelOptions.promptCache.anthropic.ttl" must be "5m" or "1h"; received "24h".');
  });

  it("rejects unsupported reasoning effort", () => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          reasoning: "maximum",
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(FAILURE_MESSAGE);
  });

  it.each([0, 0.75, 1])("accepts compaction threshold %s", (threshold) => {
    expect(
      normalizeAgentDefinition(
        { model: "openai/gpt-5.4", compaction: { threshold } },
        FAILURE_MESSAGE,
      ).compaction,
    ).toEqual({ threshold });
  });

  it.each([-0.1, 1.1, NaN, Infinity, "0.9"])(
    "rejects invalid compaction threshold %s",
    (threshold) => {
      expect(() =>
        normalizeAgentDefinition(
          { model: "openai/gpt-5.4", compaction: { threshold } },
          FAILURE_MESSAGE,
        ),
      ).toThrow();
    },
  );

  it("explains the compaction threshold rename", () => {
    expect(() =>
      normalizeAgentDefinition(
        { model: "openai/gpt-5.4", compaction: { thresholdPercent: 0.9 } },
        FAILURE_MESSAGE,
      ),
    ).toThrow('Rename "compaction.thresholdPercent" to "compaction.threshold"');
  });

  it("keeps an experimental compaction strategy, and rejects what isn't one", () => {
    expect(() =>
      normalizeAgentDefinition(
        { model: "openai/gpt-5.4", experimental: { compaction: () => undefined } },
        FAILURE_MESSAGE,
      ),
    ).toThrow(/Unknown key "compaction"/);
    expect(() =>
      normalizeAgentDefinition(
        { model: "openai/gpt-5.4", experimental: { unknownExperimental: {} } },
        FAILURE_MESSAGE,
      ),
    ).toThrow(/Unknown key "unknownExperimental"/);
  });

  it("rejects a strategy set under the stable compaction key", () => {
    expect(() =>
      normalizeAgentDefinition(
        { model: "openai/gpt-5.4", compaction: { compact: () => undefined } },
        FAILURE_MESSAGE,
      ),
    ).toThrow(/Unknown key "compact"/);
  });

  it("accepts agent limits and keeps the session usage function", () => {
    const sessionUsage = ({ window }: { window: { inputTokens: number } }) =>
      window.inputTokens >= 1_000;
    const definition = normalizeAgentDefinition(
      {
        model: "openai/gpt-5.5",
        limits: {
          interactionTimeoutMs: 900_000,
          sessionTimeoutMs: 86_400_000,
          sessionUsage,
        },
      },
      FAILURE_MESSAGE,
    );

    expect(definition.limits).toEqual({
      interactionTimeoutMs: 900_000,
      sessionTimeoutMs: 86_400_000,
      sessionUsage,
    });
    expect(definition.limits?.sessionUsage).toBe(sessionUsage);
  });

  it("accepts structured limits.sessionUsage configs with optional onExceed", () => {
    const limit = ({ window }: { window: { inputTokens: number } }) => window.inputTokens >= 1_000;
    expect(
      normalizeAgentDefinition(
        { model: "openai/gpt-5.5", limits: { sessionUsage: { limit } } },
        FAILURE_MESSAGE,
      ).limits,
    ).toEqual({ sessionUsage: { limit } });
    expect(
      normalizeAgentDefinition(
        { model: "openai/gpt-5.5", limits: { sessionUsage: { limit, onExceed: "ask" } } },
        FAILURE_MESSAGE,
      ).limits,
    ).toEqual({ sessionUsage: { limit, onExceed: "ask" } });
    expect(
      normalizeAgentDefinition(
        { model: "openai/gpt-5.5", limits: { sessionUsage: { limit, onExceed: "fail" } } },
        FAILURE_MESSAGE,
      ).limits,
    ).toEqual({ sessionUsage: { limit, onExceed: "fail" } });
  });

  it.each(["interactionTimeoutMs", "sessionTimeoutMs", "sessionUsage"])(
    "accepts false to disable %s",
    (limit) => {
      const definition = normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          limits: { [limit]: false },
        },
        FAILURE_MESSAGE,
      );

      expect(definition.limits).toEqual({ [limit]: false });
    },
  );

  it.each([
    ["maxInputTokensPerSession", 200_000],
    ["maxOutputTokensPerSession", 20_000],
    ["maxTokenCostUsdPerSession", 1.5],
    ["maxInputTokensPerSession", false],
  ])("rejects the removed numeric session limit %s=%j", (key, value) => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          limits: { [key]: value },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(FAILURE_MESSAGE);
  });

  it("rejects the removed subagent max depth limit", () => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          limits: { maxSubagentDepth: 4 },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(FAILURE_MESSAGE);
  });

  it("rejects the removed agent-level workflow max subagents limit", () => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          limits: { maxSubagents: 6 },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(FAILURE_MESSAGE);
  });

  it.each([
    ["interactionTimeoutMs", 0],
    ["interactionTimeoutMs", 1.5],
    ["interactionTimeoutMs", -1],
    ["interactionTimeoutMs", "15m"],
    ["sessionTimeoutMs", 0],
    ["sessionTimeoutMs", 1.5],
    ["sessionTimeoutMs", -1],
    ["sessionTimeoutMs", "30d"],
    ["sessionUsage", true],
    ["sessionUsage", 40_000_000],
    ["sessionUsage", { inputTokens: 40_000_000 }],
    ["sessionUsage", { limit: "() => true" }],
    ["sessionUsage", { limit: (): boolean => true, onExceed: "stop" }],
    ["sessionUsage", { limit: (): boolean => true, extra: true }],
    ["sessionUsage", "() => true"],
  ])("rejects invalid session runtime limit %s=%j", (key, value) => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          limits: { [key]: value },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(FAILURE_MESSAGE);
  });

  it("rejects the old subagents maxDepth config", () => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          subagents: { maxDepth: 4 },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(FAILURE_MESSAGE);
  });

  it("accepts a workflow world package name", () => {
    const definition = normalizeAgentDefinition(
      {
        model: "openai/gpt-5.5",
        experimental: {
          workflow: {
            world: "@workflow/world-postgres",
          },
        },
      },
      FAILURE_MESSAGE,
    );

    expect(definition.experimental?.workflow).toEqual({ world: "@workflow/world-postgres" });
  });

  it("accepts a positive model-call batch size", () => {
    const definition = normalizeAgentDefinition(
      {
        model: "openai/gpt-5.5",
        experimental: {
          workflow: {
            modelCallsPerStep: 4,
          },
        },
      },
      FAILURE_MESSAGE,
    );

    expect(definition.experimental?.workflow?.modelCallsPerStep).toBe(4);
  });

  it("accepts experimental.harness HarnessMount values and rejects invalid shapes", () => {
    const harness = defineHarness({ instructions: "custom" });
    expect(
      normalizeAgentDefinition(
        { model: "openai/gpt-5.5", experimental: { harness } },
        FAILURE_MESSAGE,
      ).experimental?.harness,
    ).toBe(harness);
    expect(
      normalizeAgentDefinition(
        { model: "openai/gpt-5.5", experimental: { harness: { replace: harness } } },
        FAILURE_MESSAGE,
      ).experimental?.harness,
    ).toEqual({ replace: harness });
    expect(
      normalizeAgentDefinition(
        { model: "openai/gpt-5.5", experimental: { harness: false } },
        FAILURE_MESSAGE,
      ).experimental?.harness,
    ).toBe(false);
    expect(() =>
      normalizeAgentDefinition(
        { model: "openai/gpt-5.5", experimental: { harness: { instructions: "not-branded" } } },
        FAILURE_MESSAGE,
      ),
    ).toThrow(/experimental\.harness/);
  });

  it.each([0, 1.5, -1, Number.POSITIVE_INFINITY, "4"])(
    "rejects invalid model-call batch size %j",
    (value) => {
      expect(() =>
        normalizeAgentDefinition(
          {
            model: "openai/gpt-5.5",
            experimental: {
              workflow: {
                modelCallsPerStep: value,
              },
            },
          },
          FAILURE_MESSAGE,
        ),
      ).toThrow(FAILURE_MESSAGE);
    },
  );

  it("rejects non-string workflow world values", () => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          experimental: {
            workflow: {
              world: {
                module: "@acme/eve-world",
              },
            },
          },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(FAILURE_MESSAGE);
  });

  it("rejects empty workflow world package names", () => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          experimental: {
            workflow: {
              world: " ",
            },
          },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow('"experimental.workflow.world" must be a non-empty package name');
  });

  it.each(["node", "quickjs"] as const)("accepts workflow VM %j", (value) => {
    const definition = normalizeAgentDefinition(
      {
        model: "openai/gpt-5.5",
        experimental: {
          workflow: {
            vm: value,
          },
        },
      },
      FAILURE_MESSAGE,
    );

    expect(definition.experimental?.workflow?.vm).toBe(value);
  });

  it.each(["v8", "wasm", "", true, 1, null])("rejects invalid workflow VM %j", (value) => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          experimental: {
            workflow: {
              vm: value,
            },
          },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow('"experimental.workflow.vm" must be "node" or "quickjs"');
  });

  it.each([0, "default"] as const)("accepts workflow retention %j", (value) => {
    const definition = normalizeAgentDefinition(
      {
        model: "openai/gpt-5.5",
        experimental: {
          workflow: {
            retention: value,
          },
        },
      },
      FAILURE_MESSAGE,
    );

    expect(definition.experimental?.workflow?.retention).toBe(value);
  });

  it.each(["none", "0", 1, true, null])("rejects invalid workflow retention %j", (value) => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          experimental: {
            workflow: {
              retention: value,
            },
          },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow('"experimental.workflow.retention" must be 0 or "default"');
  });

  it.each([true, false])("rejects the removed subagentPersistentSessions flag", (value) => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          experimental: {
            subagentPersistentSessions: value,
          },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow('Unknown key "subagentPersistentSessions"');
  });

  it.each([true, false, "yes"])("rejects the removed tasks flag", (tasks) => {
    expect(() =>
      normalizeAgentDefinition(
        {
          model: "openai/gpt-5.5",
          experimental: {
            tasks,
          },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow('Unknown key "tasks"');
  });
});

describe("normalizeScheduleDefinition", () => {
  it.each(["", "  ", "Mars/Olympus", "+01:00", 42])(
    "rejects invalid schedule timezone %j",
    (timezone) => {
      expect(() =>
        normalizeScheduleDefinition(
          { cron: "0 13 * * *", timezone, content: "Send a digest." },
          "schedules/digest.ts:",
        ),
      ).toThrow(/schedules\/digest\.ts:.*IANA timezone/);
    },
  );

  it.each([
    ["america/los_angeles", "America/Los_Angeles"],
    [" utc ", "UTC"],
  ])("canonicalizes schedule timezone %j", (timezone, expected) => {
    expect(
      normalizeScheduleDefinition(
        { cron: "0 13 * * *", timezone, content: "Send a digest." },
        "schedules/digest.ts:",
      ),
    ).toMatchObject({ timezone: expected });
  });

  it.each(["approval", "needsApproval"])("rejects the removed %s field", (field) => {
    expect(() =>
      normalizeScheduleDefinition(
        {
          cron: "0 9 * * *",
          content: "Send a digest.",
          [field]: () => "user-approval",
        },
        "Expected the schedule config to match the public eve shape.",
      ),
    ).toThrow(`Unknown key "${field}"`);
  });
});

describe("normalizeInstructionsDefinition", () => {
  const message = "Expected instructions to match the public eve shape.";

  it("normalizes content with a default system role", () => {
    expect(normalizeInstructionsDefinition({ content: "Be concise." }, message)).toEqual({
      content: "Be concise.",
      role: "system",
    });
  });

  it("accepts user-role content", () => {
    expect(
      normalizeInstructionsDefinition({ content: "Tenant context.", role: "user" }, message),
    ).toEqual({ content: "Tenant context.", role: "user" });
  });

  it("rejects the retired markdown alias", () => {
    expect(() => normalizeInstructionsDefinition({ markdown: "Legacy." }, message)).toThrow(
      'Unknown key "markdown"',
    );
  });

  it.each([
    { content: "mixed", markdown: "mixed" },
    { content: "invalid", role: "assistant" },
    { markdown: "legacy", role: "system" },
    { content: "unknown", extra: true },
    {},
  ])("rejects invalid instructions definitions %#", (definition) => {
    expect(() => normalizeInstructionsDefinition(definition, message)).toThrow(message);
  });
});
