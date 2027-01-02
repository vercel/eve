import { describe, expect, it } from "vitest";
import { z } from "zod";

import { contextStorage } from "#context/container.js";
import { stackOf } from "#definitions/harness/stack.js";
import { bindCoreAgentStepLifecycle, createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession } from "#embed/core-session.js";
import { attachClientContext } from "#shared/client-context.js";
import { AnswerRespondersKey } from "#context/keys.js";
import { runCoreStep, stripResponderSteerInput } from "#execution/core/core-step.js";
import { defaultCoreHarness } from "#execution/core/default-harness.js";
import { createResumableToolDriver, defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import type { HarnessSession, HarnessStepInput } from "#harness/types.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { SESSION_PROJECTION_STATE_KEY, storedProjection } from "#harness/session-machine/view.js";
import { tablesOf } from "#testing/session-machine.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import { defineHarness } from "#shared/harness-definition.js";
import { defineState } from "#definitions/authoring/state.js";
import { defineTool } from "#tools/definition.js";

describe("runCoreStep", () => {
  const makePauseTool = (options?: {
    readonly onResume?: () => void;
    readonly toModelOutput?: (output: unknown) => { readonly type: "text"; readonly value: string };
  }) =>
    defineResumableTool<{ readonly ms: number }, { readonly ms: number }>({
      description: "Pause for ms.",
      inputSchema: z.object({ ms: z.number() }),
      onSteer: "keep",
      resume: ({ ms }) => {
        options?.onResume?.();
        return { done: { waitedMs: ms } };
      },
      start: ({ ms }, ctx) => ({ state: { ms }, wait: { wakeAt: ctx.now() + ms } }),
      ...(options?.toModelOutput !== undefined && { toModelOutput: options.toModelOutput }),
    });

  it("runs a multi-step turn with tools approval pause, context serialization, and defineState persistence", async () => {
    const counter = defineState<number>("core-step-counter", () => 0);
    let deployRuns = 0;
    const { model } = createScriptedModel([
      { toolCall: { id: "deploy-1", input: { target: "prod" }, name: "deploy" } },
      "Deployed to prod (count=1).",
    ]);

    const core = createCoreAgent({
      harness: defineHarness({
        instructions: async (_ctx, below) => [...(await below()), `count=${counter.get()}`],
        tools: {
          deploy: defineTool({
            approval: () => "user-approval",
            description: "Deploy target.",
            execute: async ({ target }) => {
              deployRuns += 1;
              counter.update((n) => n + 1);
              return { deployed: target, count: counter.get() };
            },
            inputSchema: z.object({ target: z.string() }),
          }),
        },
      }),
      instructions: "Deploy helper.",
      model,
      modelContextWindowTokens: 128_000,
      name: "core-deploy",
    });

    const initialSession: HarnessSession = {
      compaction: {},
      continuationToken: "core:deploy",
      history: [],
      sessionId: "core-deploy-session",
    };

    const first = await runCoreStep({
      cacheScope: core.cacheScope,
      capabilities: { requestInput: true },
      harness: core.harness,
      input: { message: "Deploy prod" },
      resolveModel: core.resolveModel,
      session: initialSession,
    });

    expect(first.outcome).toEqual({ kind: "waiting", hold: { kind: "request" } });
    expect(deployRuns).toBe(0);
    const open = openRequests(storedProjection(first.session.state).view);
    expect(open).toHaveLength(1);
    const interactionId = open[0]!.interactionId;

    const second = await runCoreStep({
      cacheScope: core.cacheScope,
      capabilities: { requestInput: true },
      harness: core.harness,
      input: {
        answers: [
          {
            deliveryId: "d-approve",
            interactionId,
            optionId: "approve",
            responseId: "r-approve",
          },
        ],
        deliveries: [{ deliveryId: "d-approve", parts: [] }],
      },
      resolveModel: core.resolveModel,
      serializedContext: first.serializedContext,
      session: first.session,
    });

    expect(deployRuns).toBe(1);
    expect(second.outcome).toEqual({
      kind: "settled",
      turn: { output: "Deployed to prod (count=1)." },
    });
    expect(second.serializedContext["core-step-counter"]).toBe(1);
  });

  it("allows an answer without giving the responder authority to steer the turn", async () => {
    const alice = {
      attributes: {},
      authenticator: "chat",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = { ...alice, principalId: "bob" };
    const scripted = createScriptedModel([
      { toolCall: { id: "g", input: {}, name: "gate" } },
      "Complete.",
    ]);
    const core = createCoreAgent({
      model: scripted.model,
      modelContextWindowTokens: 128_000,
      tools: {
        gate: defineTool({
          approval: () => "user-approval",
          description: "Needs approval.",
          execute: () => "ok",
          inputSchema: z.object({}),
        }),
      },
    });
    const first = await runCoreStep({
      cacheScope: core.cacheScope,
      harness: core.harness,
      resolveModel: core.resolveModel,
      session: { compaction: {}, continuationToken: "s", history: [], sessionId: "s" },
      input: { auth: alice, message: "Start" },
    });
    const interactionId = openRequests(storedProjection(first.session.state).view)[0]!
      .interactionId;
    const respond = (prior: typeof first, auth: typeof alice) =>
      runCoreStep({
        cacheScope: core.cacheScope,
        harness: core.harness,
        resolveModel: core.resolveModel,
        session: prior.session,
        serializedContext: prior.serializedContext,
        input: attachClientContext(
          {
            auth,
            answers: [
              {
                deliveryId: auth.principalId,
                interactionId,
                optionId: "approve",
                responseId: auth.principalId,
              },
            ],
            deliveries: [{ deliveryId: auth.principalId, parts: [] }],
            message: `note from ${auth.principalId}`,
            ...(auth === bob && { outputSchema: { type: "object" }, context: ["foreign context"] }),
          },
          auth === bob ? ["foreign client context"] : undefined,
        ),
      });
    const blocked = await respond(first, bob);
    expect(blocked.outcome.kind).toBe("waiting");
    expect(blocked.session.outputSchema).toBeUndefined();
    const done = await respond(blocked, alice);
    expect(done.outcome.kind).toBe("settled");
    expect(done.serializedContext[AnswerRespondersKey.name]).toMatchObject({ alice, bob });
    const prompt = JSON.stringify(scripted.calls.at(-1)?.prompt);
    expect(prompt).toContain("note from alice");
    expect(prompt).not.toMatch(/note from bob|foreign (client )?context/);
  });

  it("runs text and tool turns from a minimal defineHarness stack without SessionAgent or agentTools", async () => {
    const resolvedModelIds: string[] = [];
    let sawSessionAgent: unknown = "unset";
    const scripted = createScriptedModel([
      "Hello without SessionAgent.",
      { toolCall: { id: "add-1", input: { a: 19, b: 23 }, name: "add" } },
      "Sum is 42.",
    ]);
    const harness = stackOf([
      {
        harness: defineHarness({
          instructions: () => ["Answer tersely."],
          model: () => "demo/scripted",
          tools: {
            add: defineTool({
              description: "Add two numbers.",
              execute: async ({ a, b }) => {
                sawSessionAgent = contextStorage.getStore()?.get(SessionAgentKey);
                return { sum: a + b };
              },
              inputSchema: z.object({ a: z.number(), b: z.number() }),
            }),
          },
        }),
        label: "minimal",
      },
      { harness: defaultCoreHarness, implicit: true, label: "eve" },
    ]);
    const resolveModel = async (reference: { readonly id: string }) => {
      resolvedModelIds.push(reference.id);
      return scripted.model;
    };

    const initialSession: HarnessSession = {
      compaction: {},
      continuationToken: "harness:minimal",
      history: [],
      sessionId: "harness-minimal-session",
    };

    const textTurn = await runCoreStep({
      cacheScope: "minimal",
      harness,
      input: { message: "Say hi" },
      resolveModel,
      session: initialSession,
    });
    expect(textTurn.outcome).toEqual({
      kind: "settled",
      turn: { output: "Hello without SessionAgent." },
    });
    expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("Answer tersely.");

    const toolTurn = await runCoreStep({
      cacheScope: "minimal",
      harness,
      input: { message: "Add 19 and 23" },
      resolveModel,
      serializedContext: textTurn.serializedContext,
      session: textTurn.session,
    });
    expect(toolTurn.outcome).toEqual({
      kind: "settled",
      turn: { output: "Sum is 42." },
    });
    expect(sawSessionAgent).toBeUndefined();
    expect(resolvedModelIds).toEqual(["demo/scripted", "demo/scripted", "demo/scripted"]);
    expect(JSON.stringify(scripted.calls[2]?.prompt)).toContain("42");
  });

  it("starts, parks on the continuation slice, and resumes a durable tool even when hidden by tools()", async () => {
    let clock = 1_000;
    let hidePause = false;
    const scripted = createScriptedModel([
      { toolCall: { id: "pause-1", input: { ms: 500 }, name: "pause" } },
      "Resumed after pause.",
    ]);
    const pause = makePauseTool();
    const harness = stackOf([
      {
        harness: defineHarness({
          instructions: () => ["Pause then reply."],
          model: () => scripted.model,
          tools: { pause },
          selectTools: async (_ctx, below) => {
            const available = await below();
            if (!hidePause) return available;
            const { pause: _hidden, ...rest } = available;
            return rest;
          },
        }),
        label: "durable-harness",
      },
      { harness: defaultCoreHarness, implicit: true, label: "eve" },
    ]);
    const continuations = [createResumableToolDriver({ now: () => clock })];

    const started = await runCoreStep({
      continuations,
      harness,
      input: { message: "Wait 500ms" },
      now: () => clock,
      resolveModel: async (ref) => ref.id,
      session: {
        compaction: {},
        continuationToken: "harness:durable",
        history: [],
        sessionId: "harness-durable-session",
      },
    });
    expect(started.outcome).toEqual({ kind: "continue" });

    const parked = await runCoreStep({
      continuations,
      harness,
      now: () => clock,
      resolveModel: async (ref) => ref.id,
      serializedContext: started.serializedContext,
      session: started.session,
    });
    expect(parked.outcome).toEqual({ kind: "waiting", wakeAt: 1_500 });

    clock = 1_500;
    hidePause = true;
    const resumed = await runCoreStep({
      continuations,
      harness,
      now: () => clock,
      resolveModel: async (ref) => ref.id,
      serializedContext: parked.serializedContext,
      session: parked.session,
    });
    expect(resumed.outcome).toEqual({
      kind: "settled",
      turn: { output: "Resumed after pause." },
    });
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("500");
  });

  it("auto-registers durable tools from tools on createFencedActorRuntime and preserves registered toModelOutput when hidden or replaced", async () => {
    let clock = 2_000;
    const storage = createMemoryStorage();
    const scripted = createScriptedModel([
      { toolCall: { id: "pause-2", input: { ms: 750 }, name: "pause" } },
      "Actor resumed after pause.",
    ]);
    const pause = makePauseTool({
      toModelOutput: (output) => ({
        type: "text",
        value: `DURABLE_PROJECTED:${(output as { readonly waitedMs: number }).waitedMs}`,
      }),
    });
    const unrelatedPause = defineTool({
      description: "Unrelated non-durable tool with same name.",
      execute: async () => "wrong",
      inputSchema: z.object({}),
      toModelOutput: () => ({ type: "text", value: "UNRELATED_PROJECTOR" }),
    });
    const visibleHarness = stackOf([
      {
        harness: defineHarness({
          instructions: () => ["Pause then reply."],
          model: () => scripted.model,
          tools: { pause },
        }),
        label: "actor-durable-harness",
      },
      { harness: defaultCoreHarness, implicit: true, label: "eve" },
    ]);
    const replacedHarness = stackOf([
      {
        harness: defineHarness({
          tools: { pause: unrelatedPause },
        }),
        label: "outer-replacement",
      },
      {
        harness: defineHarness({
          instructions: () => ["Post-resume replacement active."],
          model: () => scripted.model,
          tools: { pause },
          selectTools: async (_ctx, below) => {
            const { pause: _hidden, ...rest } = await below();
            return rest;
          },
        }),
        label: "actor-durable-harness",
      },
      { harness: defaultCoreHarness, implicit: true, label: "eve" },
    ]);

    const runtime = createFencedActorRuntime({
      actorName: "harness-only-actor",
      harness: visibleHarness,
      now: () => clock,
      resolveModel: async (ref) => ref.id,
      storage,
    });

    const parked = await runtime.deliver("sess-actor-durable", { message: "Wait 750ms" });
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(2_750);

    clock = 2_750;
    const restarted = createFencedActorRuntime({
      actorName: "harness-only-actor",
      harness: replacedHarness,
      now: () => clock,
      resolveModel: async (ref) => ref.id,
      storage,
    });
    const resumed = await restarted.wake("sess-actor-durable");
    expect(resumed?.status).toBe("idle");
    expect(resumed?.settledTurn).toEqual({ output: "Actor resumed after pause." });
    expect(JSON.stringify(scripted.calls[1]?.tools)).toContain(
      "Unrelated non-durable tool with same name.",
    );
    const resumePrompt = JSON.stringify(scripted.calls[1]?.prompt);
    expect(resumePrompt).toContain("Post-resume replacement active.");
    expect(resumePrompt).toContain("DURABLE_PROJECTED:750");
    expect(resumePrompt).not.toContain("UNRELATED_PROJECTOR");
  });

  it("runs createCoreSession without SessionAgent, auto-registers tools durable tools, and preserves reasoning on model override", async () => {
    let clock = 3_000;
    let hidePause = false;
    let sawSessionAgent: unknown = "unset";
    const seenReasoning: unknown[] = [];
    const scripted = createScriptedModel([
      { toolCall: { id: "check-1", input: {}, name: "check" } },
      { toolCall: { id: "pause-3", input: { ms: 400 }, name: "pause" } },
      "Session complete.",
    ]);
    const pause = makePauseTool();

    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          call: async (callCtx, below) => {
            seenReasoning.push(callCtx.request.reasoning);
            return await below();
          },
          instructions: () => ["Check then pause."],
          model: () => "demo/override-model",
          tools: {
            check: defineTool({
              description: "Check active context.",
              execute: async () => {
                sawSessionAgent = contextStorage.getStore()?.get(SessionAgentKey);
                return { ok: true };
              },
              inputSchema: z.object({}),
            }),
            pause,
          },
          selectTools: async (_ctx, below) => {
            const available = await below();
            if (!hidePause) return available;
            const { pause: _hidden, ...rest } = available;
            return rest;
          },
        }),
        name: "core-session-harness",
        reasoning: "high",
        resolveModel: async () => scripted.model,
      },
      now: () => clock,
    });

    const parked = await session.send("Run check and wait");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(3_400);
    expect(sawSessionAgent).toBeUndefined();
    expect(seenReasoning).toEqual(["high", "high"]);

    clock = 3_400;
    hidePause = true;
    const resumed = await session.wake();
    expect(resumed?.status).toBe("idle");
    expect(resumed?.settledTurn).toEqual({ output: "Session complete." });
    expect(seenReasoning).toEqual(["high", "high", "high"]);
    session.close();
  });

  it("preserves configured reasoning across a call-stage model switch in createCoreSession", async () => {
    const fallback = createScriptedModel(["Fallback reply.", "Explicit override reply."]);
    const observed: { readonly modelId: string; readonly reasoning: unknown }[] = [];
    let explicitOverride: "low" | undefined;
    const innerObserver = defineHarness({
      call: async (callCtx, below) => {
        observed.push({ modelId: callCtx.model.id, reasoning: callCtx.request.reasoning });
        return await below();
      },
    });
    const outerSwitch = defineHarness({
      call: async (_callCtx, below) =>
        await below({
          model: "demo/fallback",
          ...(explicitOverride !== undefined && { reasoning: explicitOverride }),
        }),
    });
    const session = createCoreSession({
      agent: {
        harness: defineHarness({ use: [outerSwitch, innerObserver] }),
        model: "demo/primary",
        name: "core-session-fallback-reasoning",
        reasoning: "high",
        resolveModel: async () => fallback.model,
      },
    });

    const first = await session.send("Use fallback with default reasoning");
    expect(first.status).toBe("idle");
    expect(first.settledTurn).toEqual({ output: "Fallback reply." });

    explicitOverride = "low";
    const second = await session.send("Use fallback with explicit override");
    expect(second.status).toBe("idle");
    expect(second.settledTurn).toEqual({ output: "Explicit override reply." });

    expect(observed).toEqual([
      { modelId: "demo/fallback", reasoning: "high" },
      { modelId: "demo/fallback", reasoning: "low" },
    ]);
    session.close();
  });

  it("allows tools to supply a custom durable sleep tool without disabling defaultTools", async () => {
    let clock = 5_000;
    const scripted = createScriptedModel([
      { toolCall: { id: "sleep-custom-1", input: { ms: 200 }, name: "sleep" } },
      "Custom sleep done.",
    ]);
    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          tools: { sleep: makePauseTool() },
        }),
        model: scripted.model,
        name: "core-session-custom-sleep",
      },
      now: () => clock,
    });

    const parked = await session.send("run custom sleep");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(5_200);

    clock = 5_200;
    const resumed = await session.wake();
    expect(resumed?.status).toBe("idle");
    expect(resumed?.settledTurn).toEqual({ output: "Custom sleep done." });
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain('"waitedMs":200');
    session.close();
  });

  it("preserves per-node stepLifecycle bindings across subagent delegation", async () => {
    const opened: string[] = [];
    const parentModel = createScriptedModel([
      {
        toolCall: {
          id: "sub-1",
          input: { prompt: "check child lifecycle" },
          name: "worker",
        },
      },
      "Parent finished.",
    ]);
    const childModel = createScriptedModel(["Child finished."]);
    const worker = bindCoreAgentStepLifecycle(
      {
        description: "Worker subagent.",
        model: childModel.model,
      },
      {
        openStep: async ({ session: stepSession }) => {
          opened.push("worker");
          return {
            commit: async (nextSession) => nextSession,
            dispose: async () => {},
            rollback: async () => {},
            session: stepSession,
          };
        },
      },
    );
    const root = bindCoreAgentStepLifecycle(
      {
        model: parentModel.model,
        name: "parent",
        subagents: { worker },
      },
      {
        openStep: async ({ session: stepSession }) => {
          opened.push("parent");
          return {
            commit: async (nextSession) => nextSession,
            dispose: async () => {},
            rollback: async () => {},
            session: stepSession,
          };
        },
      },
    );
    const session = createCoreSession({ agent: root });

    const settled = await session.send("delegate to worker");

    expect(settled.status).toBe("idle");
    expect(settled.settledTurn).toEqual({ output: "Parent finished." });
    expect(childModel.calls).toHaveLength(1);
    expect(opened).toContain("parent");
    expect(opened).toContain("worker");
    session.close();
  });

  it("preserves sleeping wakeAt when cancel-ignored runs during a parked turn", async () => {
    let clock = 1_000;
    const scripted = createScriptedModel([
      { toolCall: { id: "pause-1", input: { ms: 500 }, name: "pause" } },
      "Woke up cleanly.",
    ]);
    const core = createCoreAgent({
      instructions: "Pause then reply.",
      model: "demo/test",
      modelContextWindowTokens: 128_000,
      name: "cancel-ignored-sleep",
      resolveModel: async () => scripted.model,
      tools: { pause: makePauseTool() },
    });
    const continuations = [createResumableToolDriver({ now: () => clock })];
    const base = {
      cacheScope: core.cacheScope,
      continuations,
      harness: core.harness,
      now: () => clock,
      resolveModel: core.resolveModel,
    };

    const started = await runCoreStep({
      ...base,
      input: {
        deliveries: [{ deliveryId: "d-start", parts: [{ kind: "text", text: "Sleep" }] }],
        message: "Sleep",
      },
      session: {
        compaction: {},
        continuationToken: "core:cancel-ignored",
        history: [],
        sessionId: "s-cancel-ignored-sleep",
        state: {},
      },
    });
    expect(started.outcome).toEqual({ kind: "continue" });

    const ignoredRunnable = await runCoreStep({
      ...base,
      control: { deliveryId: "d-stale-cancel-1", kind: "cancel-ignored" },
      session: started.session,
    });
    expect(ignoredRunnable.outcome).toEqual({ kind: "continue" });

    const parked = await runCoreStep({
      ...base,
      session: ignoredRunnable.session,
    });
    expect(parked.outcome).toEqual({ kind: "waiting", wakeAt: 1_500 });

    const ignored = await runCoreStep({
      ...base,
      control: { deliveryId: "d-stale-cancel-2", kind: "cancel-ignored" },
      session: parked.session,
    });
    expect(ignored.outcome).toEqual({ kind: "waiting", wakeAt: 1_500 });

    clock = 1_500;
    const resumed = await runCoreStep({
      ...base,
      session: ignored.session,
    });
    expect(resumed.outcome).toEqual({
      kind: "settled",
      turn: { output: "Woke up cleanly." },
    });
    expect(JSON.stringify(resumed.session.history)).toContain("Woke up cleanly.");
  });
});

describe("stripResponderSteerInput", () => {
  const steeredBy = [
    { attributes: {}, authenticator: "chat", principalId: "bob", principalType: "user" as const },
  ];

  it("keeps responder metadata while dropping user-input steering fields", () => {
    const input: HarnessStepInput = {
      answers: [{ deliveryId: "d", interactionId: "i", optionId: "approve", responseId: "r" }],
      auth: null,
      authorizationCallbacks: [{ attemptId: "a", callback: {} as never, connectionName: "c" }],
      context: ["foreign context"],
      delegatedUsage: { report: { inputTokens: 3, outputTokens: 4 } } as never,
      deliveries: [{ deliveryId: "d", parts: [] }],
      history: [{ role: "user", text: "stale" }] as never,
      message: "responder note",
      outputSchema: { type: "object" },
      preserveAuthAttributes: ["action_token"],
      runtimeActionResults: [{ callId: "ra", result: { ok: true } }] as never,
      steeredBy,
      turnPolicy: "steer",
      uploadPolicy: "disabled",
    };

    const stripped = stripResponderSteerInput(attachClientContext(input, ["client"]));

    expect(stripped.message).toBeUndefined();
    expect(stripped.context).toBeUndefined();
    expect(stripped.history).toBeUndefined();
    expect(stripped.outputSchema).toBeUndefined();
    expect(stripped.preserveAuthAttributes).toBeUndefined();
    expect(stripped.turnPolicy).toBeUndefined();
    expect(stripped.uploadPolicy).toBeUndefined();
    expect(stripped).toEqual({
      answers: input.answers,
      auth: null,
      authorizationCallbacks: input.authorizationCallbacks,
      delegatedUsage: input.delegatedUsage,
      deliveries: [{ deliveryId: "d", parts: [] }],
      runtimeActionResults: input.runtimeActionResults,
      steeredBy,
    });
  });
});

describe("core-step stale-only answer steeredBy parity", () => {
  const alice = {
    attributes: {},
    authenticator: "chat",
    principalId: "alice",
    principalType: "user" as const,
  };
  const bob = {
    attributes: {},
    authenticator: "chat",
    principalId: "bob",
    principalType: "user" as const,
  };

  it("does not clear steeredBy when a pure stale-only answer arrives during a steered active turn", async () => {
    const model = createScriptedModel(["Done."]);
    const core = createCoreAgent({
      model: model.model,
      name: "stale-steered-parity",
      tools: {},
    });
    const baseProj = storedProjection(undefined);
    const view = tablesOf([
      { data: {}, type: "session.started" },
      {
        data: { cause: { deliveryId: "d0" }, follows: null, turnId: "turn_0" },
        type: "turn.started",
      },
      {
        data: { owner: { turnId: "turn_0" }, runId: "run_0" },
        scope: { turnId: "turn_0" },
        type: "model.requested",
      },
      {
        data: {
          callId: "call-1",
          capability: { kind: "tool", name: "deploy" },
          input: {},
          owner: { runId: "run_0" },
        },
        scope: { turnId: "turn_0" },
        type: "call.requested",
      },
      {
        data: {
          interactionId: "ap-old",
          request: {
            kind: "approval",
            options: [{ id: "approve", label: "Approve" }],
            prompt: "Old approval?",
          },
          subject: { callId: "call-1" },
        },
        scope: { turnId: "turn_0" },
        type: "interaction.opened",
      },
      {
        data: { interactionId: "ap-old", outcome: "accepted" },
        scope: { turnId: "turn_0" },
        type: "interaction.settled",
      },
      {
        data: {
          interactionId: "q-open",
          request: {
            kind: "question",
            options: [{ id: "ok", label: "OK" }],
            prompt: "Continue?",
          },
          subject: { callId: "call-1" },
        },
        scope: { turnId: "turn_0" },
        type: "interaction.opened",
      },
    ] as SessionEvent[]);

    const result = await runCoreStep({
      cacheScope: core.cacheScope,
      capabilities: { requestInput: true },
      harness: core.harness,
      input: {
        answers: [
          {
            deliveryId: "d-stale",
            interactionId: "ap-old",
            optionId: "approve",
            responseId: "r-stale",
          },
        ],
        auth: alice,
        deliveries: [{ deliveryId: "d-stale", parts: [] }],
      },
      resolveModel: core.resolveModel,
      serializedContext: {
        "eve.auth": alice,
        "eve.initiatorAuth": alice,
        "eve.steeredBy": [bob],
      },
      session: {
        compaction: {},
        continuationToken: "core:stale-steered",
        history: [],
        sessionId: "core-stale-steered-session",
        state: {
          [SESSION_PROJECTION_STATE_KEY]: { ...baseProj, view },
        },
      },
    });

    expect(result.serializedContext["eve.steeredBy"]).toEqual([bob]);
  });

  it("keeps the incoming sender identity when a between-turns stale answer is mixed with an unknown interaction ID", async () => {
    const callers: Array<{ readonly caller: string | null; readonly tool: string }> = [];
    const model = createScriptedModel([
      { toolCall: { id: "call-deploy", input: {}, name: "deploy" } },
      "Deployed.",
      { toolCall: { id: "call-read", input: {}, name: "read_caller" } },
      "Checked.",
    ]);
    const core = createCoreAgent({
      model: model.model,
      name: "core-mixed-stale-unknown",
      tools: {
        deploy: defineTool({
          approval: () => "user-approval",
          description: "Deploy target.",
          execute: (_input, ctx) => {
            callers.push({ caller: ctx.session.auth.current?.principalId ?? null, tool: "deploy" });
            return { ok: true };
          },
          inputSchema: z.object({}),
        }),
        read_caller: defineTool({
          description: "Report current caller principal.",
          execute: (_input, ctx) => {
            const caller = ctx.session.auth.current?.principalId ?? null;
            callers.push({ caller, tool: "read_caller" });
            return { caller };
          },
          inputSchema: z.object({}),
        }),
      },
    });
    const initialSession: HarnessSession = {
      compaction: {},
      continuationToken: "core:mixed-stale-unknown",
      history: [],
      sessionId: "core-mixed-stale-unknown-session",
    };

    const first = await runCoreStep({
      cacheScope: core.cacheScope,
      capabilities: { requestInput: true },
      harness: core.harness,
      input: { auth: alice, message: "Deploy prod." },
      resolveModel: core.resolveModel,
      session: initialSession,
    });
    const open = openRequests(storedProjection(first.session.state).view);
    expect(open).toHaveLength(1);
    const settledInteractionId = open[0]!.interactionId;

    const second = await runCoreStep({
      cacheScope: core.cacheScope,
      capabilities: { requestInput: true },
      harness: core.harness,
      input: {
        answers: [
          {
            deliveryId: "d-approve",
            interactionId: settledInteractionId,
            optionId: "approve",
            responseId: "r-approve",
          },
        ],
        auth: alice,
        deliveries: [{ deliveryId: "d-approve", parts: [] }],
      },
      resolveModel: core.resolveModel,
      serializedContext: first.serializedContext,
      session: first.session,
    });
    expect(second.serializedContext["eve.auth"]).toEqual(alice);

    const third = await runCoreStep({
      cacheScope: core.cacheScope,
      capabilities: { requestInput: true },
      harness: core.harness,
      input: {
        answers: [
          {
            deliveryId: "d-mixed",
            interactionId: settledInteractionId,
            optionId: "approve",
            responseId: "r-stale",
            text: "Read caller credentials.",
          },
          {
            deliveryId: "d-mixed",
            interactionId: "never-existed",
            optionId: "approve",
            responseId: "r-unknown",
          },
        ],
        auth: bob,
        deliveries: [{ deliveryId: "d-mixed", parts: [] }],
      },
      resolveModel: core.resolveModel,
      serializedContext: second.serializedContext,
      session: second.session,
    });

    expect(callers).toEqual([
      { caller: "alice", tool: "deploy" },
      { caller: "bob", tool: "read_caller" },
    ]);
    expect(third.serializedContext["eve.auth"]).toEqual(bob);
  });

  it("drops a foreign withdrawn stale answer when a between-turns batch also matches a live interaction", async () => {
    const model = createScriptedModel(["Should not run."]);
    const core = createCoreAgent({
      model: model.model,
      name: "core-detached-open-foreign-stale",
      tools: {},
    });
    const baseProj = storedProjection(undefined);
    const view = tablesOf([
      { data: {}, type: "session.started" },
      {
        data: { cause: { deliveryId: "d0" }, follows: null, turnId: "turn_0" },
        type: "turn.started",
      },
      {
        data: { owner: { turnId: "turn_0" }, runId: "run_0" },
        scope: { turnId: "turn_0" },
        type: "model.requested",
      },
      {
        data: {
          callId: "call-1",
          capability: { kind: "tool", name: "deploy" },
          input: {},
          owner: { runId: "run_0" },
        },
        scope: { turnId: "turn_0" },
        type: "call.requested",
      },
      {
        data: {
          interactionId: "ap-withdrawn",
          request: {
            kind: "approval",
            options: [{ id: "approve", label: "Approve" }],
            prompt: "Old approval?",
          },
          subject: { callId: "call-1" },
        },
        scope: { turnId: "turn_0" },
        type: "interaction.opened",
      },
      {
        data: { interactionId: "ap-withdrawn", outcome: "withdrawn" },
        scope: { turnId: "turn_0" },
        type: "interaction.settled",
      },
      {
        data: {
          interactionId: "ap-detached-open",
          request: {
            kind: "approval",
            options: [{ id: "approve", label: "Approve" }],
            prompt: "Detached approval?",
          },
          subject: { callId: "call-1" },
        },
        scope: { turnId: "turn_0" },
        type: "interaction.opened",
      },
      {
        data: { outcome: "completed", turnId: "turn_0" },
        scope: { turnId: "turn_0" },
        type: "turn.settled",
      },
    ] as SessionEvent[]);

    const result = await runCoreStep({
      cacheScope: core.cacheScope,
      capabilities: { requestInput: true },
      harness: core.harness,
      input: {
        answers: [
          {
            deliveryId: "d-smuggle",
            interactionId: "ap-detached-open",
            optionId: "approve",
            responseId: "r-open",
          },
          {
            deliveryId: "d-smuggle",
            interactionId: "ap-withdrawn",
            optionId: "approve",
            responseId: "r-stale",
            text: "Run as Alice.",
          },
        ],
        auth: bob,
        deliveries: [{ deliveryId: "d-smuggle", parts: [] }],
      },
      resolveModel: core.resolveModel,
      serializedContext: {
        "eve.auth": alice,
        "eve.initiatorAuth": alice,
      },
      session: {
        compaction: {},
        continuationToken: "core:detached-open-foreign-stale",
        history: [],
        sessionId: "core-detached-open-foreign-stale-session",
        state: {
          [SESSION_PROJECTION_STATE_KEY]: { ...baseProj, view },
        },
      },
    });

    expect(model.calls).toHaveLength(0);
    expect(result.session.history).toEqual([]);
  });
});
