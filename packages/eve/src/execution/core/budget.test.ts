import { APICallError } from "ai";
import { describe, expect, it } from "vitest";

import { createCoreSession, memory } from "#embed/core-session.js";
import type { SessionUsageLimitSetting } from "#shared/agent-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";

describe("limits.sessionUsage onExceed policy", () => {
  it.each<{ readonly label: string; readonly sessionUsage: SessionUsageLimitSetting }>([
    {
      label: "bare predicate function",
      sessionUsage: ({ total }) => total.inputTokens >= 10,
    },
    {
      label: "config object with omitted onExceed",
      sessionUsage: { limit: ({ total }) => total.inputTokens >= 10 },
    },
    {
      label: "config object with onExceed: ask",
      sessionUsage: { limit: ({ total }) => total.inputTokens >= 10, onExceed: "ask" },
    },
  ])("parks on a budget continuation prompt for $label", async ({ sessionUsage }) => {
    const scripted = createScriptedModel((_opts, n) => ({
      text: `Reply ${n}`,
      usage: { inputTokens: 25, outputTokens: 5 },
    }));
    const session = createCoreSession({
      agent: {
        instructions: "Budgeted helper.",
        limits: { sessionUsage },
        model: scripted.model,
        name: "budgeted-ask",
      },
      capabilities: { requestInput: true },
      sessionId: "budgeted-ask-session",
      storage: memory(),
    });

    const first = await session.send("First turn");
    expect(first.settledTurn?.output).toBe("Reply 1");

    const second = await session.send("Second turn");
    expect(second.status).toBe("parked");
    expect(second.openInteractionIds).toHaveLength(1);
    expect(scripted.callCount()).toBe(1);

    const pending = await session.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.request.kind).toBe("budget");
  });

  it.each([
    { label: "default harness", harness: undefined },
    { label: "extends: false harness", harness: false as const },
  ])(
    "fails immediately without creating a pending interaction when onExceed is fail ($label)",
    async ({ harness }) => {
      const scripted = createScriptedModel((_opts, n) => ({
        text: `Reply ${n}`,
        usage: { inputTokens: 25, outputTokens: 5 },
      }));
      const session = createCoreSession({
        agent: {
          ...(harness !== undefined && { harness }),
          instructions: "Headless budgeted helper.",
          limits: {
            sessionUsage: {
              limit: ({ total }) => total.inputTokens >= 10,
              onExceed: "fail",
            },
          },
          model: scripted.model,
          name: "budgeted-fail",
        },
        capabilities: { requestInput: true },
        sessionId: "budgeted-fail-session",
        storage: memory(),
      });

      const first = await session.send("First turn");
      expect(first.settledTurn?.output).toBe("Reply 1");

      const second = await session.send("Second turn");
      expect(second.exit?.kind).toBe("ended");
      expect(second.openInteractionIds).toEqual([]);
      expect(await session.pending()).toEqual([]);
      expect(scripted.callCount()).toBe(1);

      const events = [];
      for await (const event of session.stream()) events.push(event);
      expect(events.filter((e) => e.type === "interaction.opened")).toEqual([]);
      expect(events.filter((e) => e.type === "session.ended")).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({
            error: expect.objectContaining({
              code: "SESSION_USAGE_LIMIT_REACHED",
              message: "The session reached its usage limit.",
            }),
            outcome: "failed",
          }),
        }),
      ]);
    },
  );

  it("stops before re-issuing a billed model call once the step went over a fail limit", async () => {
    const scripted = createScriptedModel((_opts, n) =>
      n === 1
        ? { finishReason: "other", text: "", usage: { inputTokens: 25, outputTokens: 5 } }
        : { text: `Reply ${n}`, usage: { inputTokens: 25, outputTokens: 5 } },
    );
    const session = createCoreSession({
      agent: {
        instructions: "Headless budgeted helper.",
        limits: {
          sessionUsage: { limit: ({ total }) => total.inputTokens >= 10, onExceed: "fail" },
        },
        model: scripted.model,
        name: "budgeted-retry",
      },
      sessionId: "budgeted-retry-session",
      storage: memory(),
    });

    const first = await session.send("First turn");
    expect(first.exit?.kind).toBe("ended");
    expect(scripted.callCount()).toBe(1);

    const events = [];
    for await (const event of session.stream()) events.push(event);
    expect(events.filter((e) => e.type === "session.ended")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          error: expect.objectContaining({ code: "SESSION_USAGE_LIMIT_REACHED" }),
          outcome: "failed",
        }),
      }),
    ]);
  });

  it("stops before a mid-turn compaction summary once the limit trips inside the step", async () => {
    const overflow = new APICallError({
      data: {},
      isRetryable: false,
      message: "prompt is too long: 1000000 tokens > 200000 maximum",
      requestBodyValues: {},
      responseBody: JSON.stringify({
        error: { message: "prompt is too long: 1000000 tokens > 200000 maximum" },
      }),
      statusCode: 400,
      url: "https://api.example.com/v1",
    });
    const scripted = createScriptedModel((_opts, n) =>
      n === 2 ? { error: overflow } : { text: `Reply ${n}`, usage: { inputTokens: 25 } },
    );
    const session = createCoreSession({
      agent: {
        instructions: "Headless budgeted helper.",
        limits: { sessionUsage: { limit: () => scripted.callCount() >= 2, onExceed: "fail" } },
        model: scripted.model,
        name: "budgeted-compaction",
      },
      sessionId: "budgeted-compaction-session",
      storage: memory(),
    });

    await session.send("First turn");
    const second = await session.send("Second turn");
    expect(second.exit?.kind).toBe("ended");
    expect(scripted.callCount()).toBe(2);

    const events = [];
    for await (const event of session.stream()) events.push(event);
    expect(events.filter((e) => e.type === "context.started")).toEqual([]);
    expect(events.filter((e) => e.type === "session.ended")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          error: expect.objectContaining({ code: "SESSION_USAGE_LIMIT_REACHED" }),
        }),
      }),
    ]);
  });
});
