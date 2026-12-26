import { describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { NOOP_ATTACHMENTS, resolveCoreHost, withCoreHost } from "#context/core-host.js";
import { SessionIdKey } from "#context/keys.js";
import { createCoreAgent } from "#embed/core-agent.js";
import type { EndsTurnTools } from "#execution/model-port/call/tools.js";
import { callsEndTurn, handleStepResult, type EndingCall } from "#execution/step/after-model.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { missingStructuredOutputNotice } from "#execution/core/structured-output-harness.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { eventsOf } from "#harness/publication.js";
import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { storedProjection, turnPosition } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { withOpenTurn, withPublished } from "#testing/session-machine.js";
import { defineHarness, type HarnessLastStep } from "#shared/harness-definition.js";
import type { SessionEvent } from "#protocol/session-event.js";

function call(toolName: string, overrides: Partial<EndingCall> = {}): EndingCall {
  return {
    failed: false,
    output: undefined,
    toolCallId: `call-${toolName}`,
    toolName,
    ...overrides,
  };
}

describe("callsEndTurn", () => {
  const tools: EndsTurnTools = new Map([["no_reply", true]]);

  it("ends the turn when an ending call runs beside other calls", async () => {
    expect(await callsEndTurn([call("browser__close"), call("no_reply")], tools)).toBe(true);
    expect(await callsEndTurn([call("no_reply"), call("browser__close")], tools)).toBe(true);
  });

  it("ends the turn whatever its sibling calls' outcomes", async () => {
    const calls = [call("browser__close", { failed: true }), call("no_reply")];

    expect(await callsEndTurn(calls, tools)).toBe(true);
  });

  it("keeps the turn going when the ending call fails", async () => {
    const calls = [call("browser__close"), call("no_reply", { failed: true })];

    expect(await callsEndTurn(calls, tools)).toBe(false);
  });

  it("keeps the turn going when no call can end it", async () => {
    expect(await callsEndTurn([call("browser__close")], tools)).toBe(false);
    expect(await callsEndTurn([], tools)).toBe(false);
  });

  it("ends the turn when one endsTurn function accepts, running every function", async () => {
    const declines = vi.fn(() => false);
    const accepts = vi.fn((output: unknown) => (output as { posted: boolean }).posted);
    const functions: EndsTurnTools = new Map([
      ["post_table", declines],
      ["post_chart", accepts],
    ]);
    const calls = [
      call("post_chart", { output: { posted: true } }),
      call("post_table", { output: { posted: false } }),
      call("browser__close"),
    ];

    expect(await callsEndTurn(calls, functions)).toBe(true);
    expect(declines).toHaveBeenCalledWith({ posted: false });
    expect(accepts).toHaveBeenCalledWith({ posted: true });
  });

  it("keeps the turn going when every endsTurn function declines or throws", async () => {
    const functions: EndsTurnTools = new Map([
      ["post_table", () => false],
      [
        "post_chart",
        () => {
          throw new Error("boom");
        },
      ],
    ]);

    expect(await callsEndTurn([call("post_table"), call("post_chart")], functions)).toBe(false);
  });
});

describe("handleStepResult missing outputSchema retries", () => {
  function openTurnSession(turnId: string): HarnessSession {
    const base: HarnessSession = {
      compaction: {},
      continuationToken: "http:output-schema-retry",
      history: [],
      outputSchema: {
        properties: { answer: { type: "string" } },
        required: ["answer"],
        type: "object",
      },
      sessionId: "output-schema-retry",
    };
    return withPublished(base, [
      { data: {}, type: "session.started" },
      { data: { deliveryId: `d_${turnId}` }, type: "delivery.admitted" },
      {
        data: { cause: { deliveryId: `d_${turnId}` }, follows: null, turnId },
        type: "turn.started",
      },
    ]);
  }

  function runProseStep(initial: HarnessSession) {
    let current = initial;
    const emitted: SessionEvent[] = [];
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, initial.sessionId);
    const core = createCoreAgent({ model: "openai/gpt-5.4" });
    enterSessionProjection(ctx, initial.state);
    const host = { host: { attachments: NOOP_ATTACHMENTS } };
    const runtime: StepRuntime = {
      config: {
        ctx,
        harness: core.harness,
        resolveModel: async () => {
          throw new Error("unused");
        },
      },
      consumeDeferCallerSteeredClear: () => false,
      ctx,
      emit: async (publication) => {
        emitted.push(...eventsOf(publication));
      },
      endsTurn: false,
      finalReplyOnly: false,
      hasDelegatedCaller: false,
      hostPorts: resolveCoreHost(host),
      instrumentation: undefined,
      isFrameworkTool: () => false,
      setFrameworkTools: () => {},
    };
    const store: SessionStore = {
      apply: async (change) => {
        if ("events" in change) {
          emitted.push(...change.events);
          current = withPublished(saveTransition(current, change), change.events);
        } else {
          const events = eventsOf(change);
          emitted.push(...events);
          current = withPublished(current, events);
        }
      },
      position: () => turnPosition(store.view().projection),
      publish: async (publication) => {
        emitted.push(...eventsOf(publication));
        current = withPublished(current, eventsOf(publication));
      },
      session: () => current,
      setSession: (next) => {
        current = next;
      },
      view: () => sessionView(storedProjection(current.state), current.state),
    };
    const prose = {
      catalog: { entries: new Map(), tools: {} },
      endsTurnTools: new Map(),
      modelId: "m",
      profile: {
        provider: "openai",
        supportsNativeCompaction: false,
        supportsProviderTools: false,
      },
      promptMessages: initial.history,
      result: {
        finishReason: "stop" as const,
        response: {
          messages: [
            {
              content: [{ text: "Here is prose.", type: "text" as const }],
              role: "assistant" as const,
            },
          ],
        },
        text: "Here is prose.",
        toolCalls: [],
        toolResults: [],
      },
    };
    return withCoreHost(host, async () => ({
      emitted,
      step: await handleStepResult(runtime, store, prose as never),
    }));
  }

  it("retries up to 2 times across compaction, fails with OUTPUT_SCHEMA_NOT_FULFILLED on the 3rd, and resets on a new turn", async () => {
    const initial = openTurnSession("turn_0");
    const first = await runProseStep(initial);
    expect(first.step.outcome.kind).toBe("continue");
    expect(JSON.stringify(first.step.session.history)).toContain(
      missingStructuredOutputNotice(REPLY_TOOL_NAME),
    );

    const afterCompaction: HarnessSession = { ...first.step.session, history: [] };
    const second = await runProseStep(afterCompaction);
    expect(second.step.outcome.kind).toBe("continue");

    const third = await runProseStep(second.step.session);
    expect(third.step.outcome.kind).not.toBe("continue");
    expect(third.emitted).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          error: expect.objectContaining({ code: "OUTPUT_SCHEMA_NOT_FULFILLED" }),
          outcome: "failed",
        }),
        type: "turn.settled",
      }),
    );

    const nextTurn = await runProseStep(
      withOpenTurn(
        { ...third.step.session, outputSchema: initial.outputSchema },
        { sequence: 2, turnId: "turn_1" },
      ),
    );
    expect(nextTurn.step.outcome.kind).toBe("continue");
  });

  it("populates HarnessLastStep invalidToolCalls, providerExecutedToolCalls, and usage.reasoningTokens", async () => {
    let seenLastStep: HarnessLastStep | undefined;
    const host = resolveCoreHost({ host: { attachments: NOOP_ATTACHMENTS } });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "s-last-step");
    let current = openTurnSession("turn_0");
    current = { ...current, outputSchema: undefined };
    enterSessionProjection(ctx, current.state);
    const core = createCoreAgent({
      harness: {
        replace: defineHarness({
          next: (nextCtx, below) => {
            seenLastStep = nextCtx.lastStep;
            return below();
          },
        }),
      },
      model: "openai/gpt-5",
    });
    const runtime: StepRuntime = {
      config: {
        ctx,
        harness: core.harness,
        resolveModel: async () => {
          throw new Error("unused");
        },
      },
      consumeDeferCallerSteeredClear: () => false,
      ctx,
      emit: async () => {},
      endsTurn: false,
      finalReplyOnly: false,
      hasDelegatedCaller: false,
      hostPorts: host,
      instrumentation: undefined,
      isFrameworkTool: () => false,
      setFrameworkTools: () => {},
    };
    const store: SessionStore = {
      apply: async (change) => {
        if ("events" in change) {
          current = withPublished(saveTransition(current, change), change.events);
        } else {
          current = withPublished(current, eventsOf(change));
        }
        enterSessionProjection(ctx, current.state);
      },
      position: () => turnPosition(store.view().projection),
      publish: async (publication) => {
        current = withPublished(current, eventsOf(publication));
      },
      session: () => current,
      setSession: (next) => {
        current = next;
      },
      view: () => sessionView(storedProjection(current.state), current.state),
    };
    await withCoreHost(host, () =>
      handleStepResult(runtime, store, {
        catalog: { entries: new Map(), tools: {} },
        durableModelPromptMessageCount: 1,
        endsTurnTools: new Map(),
        modelId: "m",
        profile: { provider: "openai" },
        promptMessages: [],
        result: {
          content: [
            {
              providerExecuted: true,
              toolCallId: "ws-1",
              toolName: "web_search",
              type: "tool-result",
            },
          ],
          finishReason: "stop",
          response: {
            messages: [{ content: [{ text: "done", type: "text" }], role: "assistant" }],
          },
          text: "done",
          toolCalls: [
            {
              error: new Error("bad args"),
              input: "not-json",
              invalid: true,
              toolCallId: "bad-1",
              toolName: "lookup",
              type: "tool-call",
            },
            {
              input: { query: "eve" },
              providerExecuted: true,
              toolCallId: "ws-1",
              toolName: "web_search",
              type: "tool-call",
            },
          ],
          toolResults: [],
          usage: {
            inputTokenDetails: { cacheReadTokens: 12, cacheWriteTokens: 4, noCacheTokens: 84 },
            inputTokens: 100,
            outputTokenDetails: { reasoningTokens: 35, textTokens: 15 },
            outputTokens: 50,
            totalTokens: 150,
          },
        },
      } as never),
    );

    expect(seenLastStep?.invalidToolCalls).toEqual([
      { callId: "bad-1", error: "bad args", toolName: "lookup" },
    ]);
    expect(seenLastStep?.providerExecutedToolCalls).toEqual([
      { callId: "ws-1", toolName: "web_search" },
    ]);
    expect(seenLastStep?.usage).toEqual({
      cacheReadTokens: 12,
      cacheWriteTokens: 4,
      inputTokens: 100,
      outputTokens: 50,
      reasoningTokens: 35,
    });
    expect(current.compaction.lastKnownInputTokens).toBeUndefined();
  });

  it("records prompt measurement when web_search is not provider-executed", async () => {
    const host = resolveCoreHost({ host: { attachments: NOOP_ATTACHMENTS } });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "session-measurement");
    let current: HarnessSession = openTurnSession("turn_0");
    enterSessionProjection(ctx, current.state);
    const core = createCoreAgent({ model: "openai/gpt-5" });
    const runtime: StepRuntime = {
      config: {
        ctx,
        harness: core.harness,
        resolveModel: async () => {
          throw new Error("unused");
        },
      },
      consumeDeferCallerSteeredClear: () => false,
      ctx,
      emit: async () => {},
      endsTurn: false,
      finalReplyOnly: false,
      hasDelegatedCaller: false,
      hostPorts: host,
      instrumentation: undefined,
      isFrameworkTool: () => false,
      setFrameworkTools: () => {},
    };
    const store: SessionStore = {
      apply: async (change) => {
        if ("events" in change) {
          current = withPublished(saveTransition(current, change), change.events);
        } else {
          current = withPublished(current, eventsOf(change));
        }
        enterSessionProjection(ctx, current.state);
      },
      position: () => turnPosition(store.view().projection),
      publish: async (publication) => {
        current = withPublished(current, eventsOf(publication));
      },
      session: () => current,
      setSession: (next) => {
        current = next;
      },
      view: () => sessionView(storedProjection(current.state), current.state),
    };
    await withCoreHost(host, () =>
      handleStepResult(runtime, store, {
        catalog: { entries: new Map(), tools: {} },
        durableModelPromptMessageCount: 1,
        endsTurnTools: new Map(),
        modelId: "m",
        profile: { provider: "openai" },
        promptMessages: [{ content: "hi", kind: "user", role: "user" }],
        result: {
          content: [],
          finishReason: "stop",
          response: {
            messages: [{ content: [{ text: "done", type: "text" }], role: "assistant" }],
          },
          text: "done",
          toolCalls: [
            {
              input: { query: "eve" },
              providerExecuted: false,
              toolCallId: "ws-local",
              toolName: "web_search",
              type: "tool-call",
            },
          ],
          toolResults: [],
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        },
      } as never),
    );
    expect(current.compaction.lastKnownInputTokens).toBe(100);
  });

  it("skips prompt measurement when a renamed provider-executed webSearch() tool ran", async () => {
    const host = resolveCoreHost({ host: { attachments: NOOP_ATTACHMENTS } });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "session-measurement-renamed");
    let current: HarnessSession = openTurnSession("turn_0");
    enterSessionProjection(ctx, current.state);
    const core = createCoreAgent({ model: "openai/gpt-5" });
    const runtime: StepRuntime = {
      config: {
        ctx,
        harness: core.harness,
        resolveModel: async () => {
          throw new Error("unused");
        },
      },
      consumeDeferCallerSteeredClear: () => false,
      ctx,
      emit: async () => {},
      endsTurn: false,
      finalReplyOnly: false,
      hasDelegatedCaller: false,
      hostPorts: host,
      instrumentation: undefined,
      isFrameworkTool: () => false,
      setFrameworkTools: () => {},
    };
    const store: SessionStore = {
      apply: async (change) => {
        if ("events" in change) {
          current = withPublished(saveTransition(current, change), change.events);
        } else {
          current = withPublished(current, eventsOf(change));
        }
        enterSessionProjection(ctx, current.state);
      },
      position: () => turnPosition(store.view().projection),
      publish: async (publication) => {
        current = withPublished(current, eventsOf(publication));
      },
      session: () => current,
      setSession: (next) => {
        current = next;
      },
      view: () => sessionView(storedProjection(current.state), current.state),
    };
    await withCoreHost(host, () =>
      handleStepResult(runtime, store, {
        catalog: {
          entries: new Map(),
          get: (name: string) =>
            name === "search"
              ? {
                  behavior: {
                    availability: [],
                    handling: { kind: "provider-tool", provider: "native" },
                  },
                  name: "search",
                }
              : undefined,
          tools: {},
        },
        durableModelPromptMessageCount: 1,
        endsTurnTools: new Map(),
        modelId: "m",
        profile: { provider: "openai" },
        promptMessages: [{ content: "hi", kind: "user", role: "user" }],
        result: {
          content: [],
          finishReason: "stop",
          response: {
            messages: [{ content: [{ text: "done", type: "text" }], role: "assistant" }],
          },
          text: "done",
          toolCalls: [
            {
              input: { query: "eve" },
              providerExecuted: true,
              toolCallId: "ws-renamed",
              toolName: "search",
              type: "tool-call",
            },
          ],
          toolResults: [],
          usage: { inputTokens: 80000, outputTokens: 20, totalTokens: 80020 },
        },
      } as never),
    );
    expect(current.compaction.lastKnownInputTokens).toBeUndefined();
  });

  it("does not mark a parked batch endsTurn when foreground continuations run beside an endsTurn tool", async () => {
    let current = withOpenTurn(
      {
        compaction: {},
        continuationToken: "http:fg-continuation-ends-turn",
        history: [],
        sessionId: "fg-continuation-ends-turn",
      },
      { sequence: 1, turnId: "turn_0" },
    );
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, current.sessionId);
    enterSessionProjection(ctx, current.state);
    const core = createCoreAgent({ model: "openai/gpt-5.4" });
    const host = { host: { attachments: NOOP_ATTACHMENTS } };
    const runtime: StepRuntime = {
      config: {
        ctx,
        harness: core.harness,
        resolveModel: async () => {
          throw new Error("unused");
        },
      },
      consumeDeferCallerSteeredClear: () => false,
      ctx,
      emit: async () => {},
      endsTurn: true,
      finalReplyOnly: false,
      hasDelegatedCaller: false,
      hostPorts: resolveCoreHost(host),
      instrumentation: undefined,
      isFrameworkTool: () => false,
      setFrameworkTools: () => {},
    };
    const store: SessionStore = {
      apply: async (change) => {
        if ("events" in change) {
          current = withPublished(saveTransition(current, change), change.events);
        } else {
          current = withPublished(current, eventsOf(change));
        }
        enterSessionProjection(ctx, current.state);
      },
      position: () => turnPosition(store.view().projection),
      publish: async (publication) => {
        current = withPublished(current, eventsOf(publication));
      },
      session: () => current,
      setSession: (next) => {
        current = next;
      },
      view: () => sessionView(storedProjection(current.state), current.state),
    };

    const step = await withCoreHost(host, () =>
      handleStepResult(runtime, store, {
        catalog: { entries: new Map(), get: () => undefined, tools: {} },
        endsTurnTools: new Map([["no_reply", true]]),
        modelId: "m",
        profile: { provider: "openai" },
        promptMessages: [{ content: "hi", kind: "user", role: "user" }],
        result: {
          continuations: [
            {
              callId: "call-workflow",
              kind: "workflow-tool",
              state: { phase: "starting" },
              version: 1,
            },
          ],
          finishReason: "tool-calls",
          response: {
            messages: [
              {
                content: [
                  {
                    input: {},
                    toolCallId: "call-workflow",
                    toolName: "deploy_service",
                    type: "tool-call",
                  },
                  {
                    input: {},
                    toolCallId: "call-no-reply",
                    toolName: "no_reply",
                    type: "tool-call",
                  },
                ],
                role: "assistant",
              },
              {
                content: [
                  {
                    output: { type: "json", value: { ok: true } },
                    toolCallId: "call-no-reply",
                    toolName: "no_reply",
                    type: "tool-result",
                  },
                ],
                role: "tool",
              },
            ],
          },
          text: "",
          toolCalls: [
            {
              input: {},
              toolCallId: "call-workflow",
              toolName: "deploy_service",
              type: "tool-call",
            },
            { input: {}, toolCallId: "call-no-reply", toolName: "no_reply", type: "tool-call" },
          ],
          toolResults: [
            {
              input: {},
              output: { ok: true },
              toolCallId: "call-no-reply",
              toolName: "no_reply",
              type: "tool-result",
            },
          ],
        },
      } as never),
    );

    expect(step.outcome.kind).toBe("continue");
    const batches = store.view().turn.batches;
    expect(batches).toHaveLength(1);
    expect(batches[0]?.endsTurn).toBeUndefined();
  });
});
