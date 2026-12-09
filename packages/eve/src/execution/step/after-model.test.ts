import { describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { resolveCoreHost } from "#execution/core-host.js";
import type { EndsTurnTools } from "#execution/model-port/call/tools.js";
import { callsEndTurn, handleStepResult, type EndingCall } from "#execution/step/after-model.js";
import type { SessionStore, StepRuntime } from "#execution/step-session.js";
import { FINAL_OUTPUT_MISSING } from "#harness/final-output.js";
import { eventsOf } from "#harness/publication.js";
import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { readTurnState } from "#harness/session-machine/state.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { storedProjection, turnPosition } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { withPublished } from "#internal/testing/session-machine.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";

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
    ctx.set(SessionAgentKey, createCoreAgent({ model: "openai/gpt-5.4" }).agent);
    enterSessionProjection(ctx, initial.state);
    const runtime: StepRuntime = {
      config: {
        resolveModel: async () => {
          throw new Error("unused");
        },
        tools: new Map(),
      },
      consumeDeferCallerSteeredClear: () => false,
      ctx,
      emit: async (publication) => {
        emitted.push(...eventsOf(publication));
      },
      endsTurn: false,
      finalReplyOnly: false,
      hasDelegatedCaller: false,
      hostPorts: resolveCoreHost({}),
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
    return handleStepResult(runtime, store, prose as never).then((step) => ({
      emitted,
      step,
    }));
  }

  it("retries up to 2 times across compaction, fails with OUTPUT_SCHEMA_NOT_FULFILLED on the 3rd, and resets on a new turn", async () => {
    const first = await runProseStep(openTurnSession("turn_0"));
    expect(first.step.outcome.kind).toBe("continue");
    expect(readTurnState(first.step.session.state).missingFinalOutputRetries).toEqual({
      count: 1,
      turnId: "turn_0",
    });
    expect(JSON.stringify(first.step.session.history)).toContain(FINAL_OUTPUT_MISSING);

    const afterCompaction: HarnessSession = { ...first.step.session, history: [] };
    const second = await runProseStep(afterCompaction);
    expect(second.step.outcome.kind).toBe("continue");
    expect(readTurnState(second.step.session.state).missingFinalOutputRetries).toEqual({
      count: 2,
      turnId: "turn_0",
    });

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

    const nextTurn = await runProseStep(openTurnSession("turn_1"));
    expect(nextTurn.step.outcome.kind).toBe("continue");
    expect(readTurnState(nextTurn.step.session.state).missingFinalOutputRetries).toEqual({
      count: 1,
      turnId: "turn_1",
    });
  });
});
