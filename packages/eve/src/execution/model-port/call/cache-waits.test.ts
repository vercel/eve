import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { HistoryStateKey } from "#context/keys.js";
import { PROMPT_CACHE_ANNOUNCEMENT_KEY } from "#execution/core/cache-aware-waits.js";
import { createBackgroundTasksHarness } from "#execution/tasks/harness.js";
import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { foldPublication } from "#harness/session-machine/current.js";
import { saveContinuations } from "#harness/session-machine/transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { createResumableToolDriver } from "#hosts/fenced/durable-tools.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import { createScriptedModel, type ScriptedTurn } from "#testing/scripted-model.js";
import { taskWaitTool } from "#tools/provided/task-wait.js";

function scripted(
  spec: {
    readonly fail?: boolean;
    readonly modelId?: string;
    readonly provider?: string;
    readonly toolCall?: { readonly id: string; readonly input: unknown; readonly name: string };
  } = {},
) {
  const step: ScriptedTurn = spec.fail
    ? { error: new Error("primary failed") }
    : spec.toolCall !== undefined
      ? { toolCall: spec.toolCall }
      : "ok";
  return createScriptedModel([step], {
    modelId: spec.modelId ?? "anthropic/claude-sonnet-4-5",
    provider: spec.provider ?? "gateway.language-model",
  });
}

const userTexts = (prompt: LanguageModelV4CallOptions["prompt"]): string[] =>
  prompt
    .filter((message) => message.role === "user")
    .map((message) =>
      message.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("")
        .trim(),
    );

const systemTexts = (prompt: LanguageModelV4CallOptions["prompt"]): string[] =>
  prompt
    .filter((message) => message.role === "system")
    .map((message) => (typeof message.content === "string" ? message.content : ""));

const blankSession = (sessionId: string): HarnessSession => ({
  compaction: {},
  continuationToken: "http:test",
  history: [],
  sessionId,
});

describe("model-coupled prompt-cache context announcements", () => {
  it("emits user-scoped context messages on mid-session model changes without touching system prompts", async () => {
    const anthropic5m = scripted({ modelId: "anthropic/claude-sonnet-4-5" });
    const gemini = scripted({ modelId: "google/gemini-4-neon" });
    const anthropic1h = scripted({
      modelId: "claude-opus-5-5",
      provider: "anthropic.messages",
    });

    let active: "anthropic-5m" | "gemini" | "anthropic-1h" = "anthropic-5m";
    const dynamicModel: Harness = defineHarness({
      model: () => {
        if (active === "gemini") {
          return {
            model: "google/gemini-4-neon",
            modelOptions: { experimentalCacheAwareWaits: true },
          };
        }
        if (active === "anthropic-1h") {
          return {
            model: "claude-opus-5-5",
            modelOptions: {
              promptCache: { anthropic: { ttl: "1h" } },
              experimentalCacheAwareWaits: true,
            },
          };
        }
        return {
          model: "anthropic/claude-sonnet-4-5",
          modelOptions: { experimentalCacheAwareWaits: true },
        };
      },
    });

    const ctx = new ContextContainer();
    const runTurn = (session: HarnessSession, message: string) =>
      contextStorage.run(ctx, () =>
        createBareStepRunner({
          agent: {
            harness: dynamicModel,
            instructions: "Base rules.",
            model: { id: "anthropic/claude-sonnet-4-5" },
          },
          ctx,
          handleEvent: async (pub) => void foldPublication(ctx, pub),
          resolveModel: async (ref) =>
            ref.id === "google/gemini-4-neon"
              ? gemini.model
              : ref.id === "claude-opus-5-5"
                ? anthropic1h.model
                : anthropic5m.model,
          tools: new Map(),
        })(session, { message }),
      );

    let session = blankSession("model-switch");

    session = (await runTurn(session, "Turn 1")).session;
    expect(systemTexts(anthropic5m.calls[0]!.prompt)).toEqual(["Base rules."]);
    expect(userTexts(anthropic5m.calls[0]!.prompt)).toEqual([
      expect.stringContaining("~5m"),
      "Turn 1",
    ]);
    expect(ctx.get(HistoryStateKey)?.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY]).toBe("5m");

    session = (await runTurn(session, "Turn 2")).session;
    expect(userTexts(anthropic5m.calls[1]!.prompt)).toEqual([
      expect.stringContaining("~5m"),
      "Turn 1",
      "Turn 2",
    ]);

    active = "gemini";
    session = (await runTurn(session, "Turn 3")).session;
    expect(userTexts(gemini.calls[0]!.prompt)).toEqual([
      expect.stringContaining("~5m"),
      "Turn 1",
      "Turn 2",
      expect.stringContaining("no longer uses the 5m wait budget"),
      "Turn 3",
    ]);
    expect(ctx.get(HistoryStateKey)?.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY]).toBe("");

    session = (await runTurn(session, "Turn 4")).session;
    expect(userTexts(gemini.calls[1]!.prompt)).toEqual([
      expect.stringContaining("~5m"),
      "Turn 1",
      "Turn 2",
      expect.stringContaining("no longer uses the 5m wait budget"),
      "Turn 3",
      "Turn 4",
    ]);

    active = "anthropic-1h";
    session = (await runTurn(session, "Turn 5")).session;
    expect(userTexts(anthropic1h.calls[0]!.prompt)).toEqual([
      expect.stringContaining("~5m"),
      "Turn 1",
      "Turn 2",
      expect.stringContaining("no longer uses the 5m wait budget"),
      "Turn 3",
      "Turn 4",
      expect.stringContaining("~1h"),
      "Turn 5",
    ]);
    expect(ctx.get(HistoryStateKey)?.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY]).toBe("1h");
  });

  it("respects request-stage gateway caching overrides", async () => {
    const run = async (input: {
      readonly referenceOptions?: Record<string, JsonObject>;
      readonly requestOptions?: Record<string, JsonObject>;
    }) => {
      const anthropic = scripted();
      const ctx = new ContextContainer();
      await contextStorage.run(ctx, () =>
        createBareStepRunner({
          agent: {
            ...(input.requestOptions !== undefined && {
              harness: defineHarness({
                request: async (_ctx, below) => ({
                  ...(await below()),
                  providerOptions: input.requestOptions,
                }),
              }),
            }),
            model: {
              id: anthropic.model.modelId,
              experimentalCacheAwareWaits: true,
              ...(input.referenceOptions !== undefined && {
                providerOptions: input.referenceOptions,
              }),
            },
          },
          ctx,
          handleEvent: async (pub) => void foldPublication(ctx, pub),
          resolveModel: async () => anthropic.model,
          tools: new Map(),
        })(blankSession("req-stage"), { message: "Check" }),
      );
      return {
        announced: ctx.get(HistoryStateKey)?.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY],
        users: userTexts(anthropic.calls[0]!.prompt),
      };
    };

    expect(await run({ requestOptions: { gateway: { caching: "none" } } })).toEqual({
      announced: undefined,
      users: ["Check"],
    });
    expect(
      await run({
        referenceOptions: { gateway: { caching: "none" } },
        requestOptions: { gateway: { caching: "auto" } },
      }),
    ).toEqual({
      announced: "5m",
      users: [expect.stringContaining("240s"), "Check"],
    });
  });

  it("drops the Anthropic announcement when a call-stage fallback switches models mid-step", async () => {
    const primary = scripted({ fail: true, modelId: "anthropic/claude-sonnet-4-5" });
    const fallback = scripted({ modelId: "openai/gpt-5" });
    const ctx = new ContextContainer();

    await contextStorage.run(ctx, () =>
      createBareStepRunner({
        agent: {
          harness: defineHarness({
            call: async (_ctx, below) => {
              try {
                return await below();
              } catch {
                return await below({ model: "openai/gpt-5" });
              }
            },
          }),
          model: {
            id: "anthropic/claude-sonnet-4-5",
            experimentalCacheAwareWaits: true,
          },
        },
        ctx,
        handleEvent: async (pub) => void foldPublication(ctx, pub),
        resolveModel: async (ref) => (ref.id === "openai/gpt-5" ? fallback.model : primary.model),
        tools: new Map(),
      })(blankSession("fallback"), { message: "Hello" }),
    );

    expect(userTexts(fallback.calls[0]!.prompt)).toEqual(["Hello"]);
    expect(
      ctx.get(HistoryStateKey)?.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY],
    ).toBeUndefined();
  });

  it("leaves eve__task_wait inputs and timers unchanged", async () => {
    const anthropic = scripted({
      toolCall: { id: "wait1", input: { timeoutSeconds: 540 }, name: taskWaitTool.name },
    });
    const base = blankSession("wait-untouched");
    const seeded = saveTransition(
      base,
      saveContinuations(sessionView(storedProjection(base.state), base.state), [
        {
          callId: "job-1",
          detached: true,
          kind: "builtin-durable",
          onSteer: "keep",
          state: { toolName: "job" },
          task: {
            holdsTurn: true,
            status: "working",
            taskId: "job-1",
            taskKind: "tool",
            toolName: "job",
            waitingOn: "hook",
          },
          version: 1,
          waiting: { hookTokens: ["job-hook-1"] },
        },
      ]),
    );
    const before = Date.now();
    const runner = createBareStepRunner({
      agent: {
        model: {
          id: anthropic.model.modelId,
          experimentalCacheAwareWaits: true,
        },
      },
      continuations: [createResumableToolDriver({})],
      harness: [createBackgroundTasksHarness()],
      resolveModel: async () => anthropic.model,
      tools: new Map(),
    });
    let result = await runner(seeded, { message: "Wait" });
    while (result.outcome.kind === "continue") result = await runner(result.session);

    expect(result.outcome.kind).toBe("waiting");
    const wakeAt = result.outcome.kind === "waiting" ? result.outcome.wakeAt : undefined;
    expect(wakeAt).toBeDefined();
    expect(wakeAt! - before).toBeGreaterThanOrEqual(539_000);
    expect(wakeAt! - before).toBeLessThanOrEqual(545_000);
    expect(userTexts(anthropic.calls[0]!.prompt)).toEqual(
      expect.arrayContaining([expect.stringContaining("240s"), "Wait"]),
    );
  });
});
