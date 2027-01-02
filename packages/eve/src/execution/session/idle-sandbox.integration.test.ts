// @linux-only: idle sandbox lifecycle on local Workflow World
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineHook, type HookDefinition } from "#definitions/authoring/hook.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createDurableSessionState, readDurableSession } from "#execution/durable-session-store.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { applyValueDelta } from "#execution/session/value-delta.js";
import type { HarnessSession } from "#harness/types.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import { stopIdleSessionSandboxStep } from "#hosts/workflow/session/idle-sandbox-step.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, toolCallsStreamResult } from "#testing/scripted-model.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import {
  installWorkflowStepFaults,
  type WorkflowStepFaultPlan,
} from "#testing/session-host/workflow-faults.js";
import { startSessionOwner } from "#testing/workflow-test-helpers.js";
import { currentTestWorld } from "#testing/workflow-test-world.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

afterEach(() => {
  vi.useRealTimers();
});

type TestAppDescriptor = NonNullable<Parameters<typeof createTestRuntime>[0]>;

const SETTLE_MS = 40;

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;

function scriptedAgent(script: (prompt: string, firstUser: string) => StreamResult) {
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ prompt }) =>
        script(
          JSON.stringify(prompt),
          JSON.stringify(prompt.find((message) => message.role === "user")?.content ?? ""),
        ),
      modelId: "scripted",
      provider: "eve-test",
    }),
  );
  return {
    definition: defineAgent({
      model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
    }),
  };
}

function sandboxOnTurns(opens: (turn: number) => boolean = () => true): HookDefinition {
  let turn = 0;
  return defineHook({
    events: {
      async "turn.started"(_event, ctx) {
        turn += 1;
        if (opens(turn)) await ctx.getSandbox();
      },
    },
  });
}

async function withSession(
  options: {
    readonly agent?: TestAppDescriptor["agent"];
    readonly beforeSandboxStart?: TestAppDescriptor["beforeSandboxStart"];
    readonly name: string;
    readonly input: { readonly message?: string };
    readonly hooks?: TestAppDescriptor["hooks"];
    readonly tools?: TestAppDescriptor["tools"];
    readonly sandboxIdle: TestAppDescriptor["sandboxIdle"];
    readonly stepFaults?: WorkflowStepFaultPlan;
  },
  body: (session: {
    readonly id: string;
    events(): string[];
    nextTurn(): Promise<SessionStreamEvent[]>;
    nextUntil(matches: (event: SessionStreamEvent) => boolean): Promise<SessionStreamEvent[]>;
    send(message: string): Promise<void>;
    answer(interactionId: string): Promise<void>;
    cancel(): Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const runtime = await createTestRuntime({
    agent: { ...options.agent, name: options.name },
    beforeSandboxStart: options.beforeSandboxStart,
    ...(options.hooks !== undefined && { hooks: options.hooks }),
    ...(options.tools !== undefined && { tools: options.tools }),
    sandboxIdle: options.sandboxIdle,
  });
  await runtime.run(async () => {
    const faults =
      options.stepFaults === undefined
        ? undefined
        : installWorkflowStepFaults(currentTestWorld(), options.stepFaults);
    const run = await startSessionOwner(workflowEntry, [
      {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        sessionTimeoutMs: false,
        input: options.input,
        serializedContext: {
          ...buildSerializedContext({ auth: ALICE, channelKind: "http" }),
          "eve.capabilities": { requestInput: true },
        },
      },
    ]);
    const inbox = sessionInboxHookToken(sessionCommandHookToken(run.runId));
    const stream = captureTurnEvents(run);
    const id = run.runId;
    try {
      await body({
        cancel: () => resumeRoutedHook(inbox, { deliveryId: "cancel-turn", kind: "cancel" }),
        id,
        events: () =>
          runtime.sandboxEvents
            .filter((event) => event.endsWith(`:${id}`))
            .map((event) => event.replace(`:${id}`, "")),
        nextTurn: () => stream.nextTurn(),
        nextUntil: (matches) => stream.nextUntil(matches),
        send: async (message) => {
          const delivery = createChannelDeliveryMetadata({
            channelKind: "http",
            channelName: "test",
          });
          await vi.waitFor(() =>
            resumeRoutedHook(inbox, { auth: ALICE, delivery, kind: "send", payload: { message } }),
          );
        },
        answer: async (interactionId) => {
          await resumeRoutedHook(inbox, {
            auth: ALICE,
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            kind: "send",
            payload: { answers: [{ interactionId, optionId: "approve" }] },
          });
        },
      });
    } finally {
      faults?.restore();
      stream.dispose();
      await run.cancel().catch(() => undefined);
    }
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

describe("idle sandbox stop on the in-process host", () => {
  it("stops the sandbox once the session goes idle, and resumes it only when a later turn uses it", async () => {
    await withSession(
      {
        input: { message: "Alice opens the project notes." },
        hooks: { sandbox: sandboxOnTurns() },
        name: "idle-stop-in-process",
        sandboxIdle: { idleTimeoutMs: 0 },
      },
      async (session) => {
        await session.nextTurn();
        await vi.waitFor(() => expect(session.events()).toEqual(["definition", "start", "idle"]));

        await session.send("Alice asks for a summary of the notes.");
        await session.nextTurn();
        await vi.waitFor(() =>
          expect(session.events()).toEqual(["definition", "start", "idle", "resume", "idle"]),
        );
      },
    );
  });

  it("adds no stop when nothing opened the sandbox, and prewarming with 0 does not start it", async () => {
    await withSession(
      {
        input: {},
        name: "idle-untouched-in-process",
        sandboxIdle: { idleTimeoutMs: 0 },
      },
      async (session) => {
        await session.send("Alice asks for a short greeting.");
        await session.nextTurn();
        await settle();

        expect(session.events()).toEqual([]);
      },
    );
  });

  it("keeps the sandbox running into a turn that a hook starts with ctx.continue()", async () => {
    let settled = 0;
    await withSession(
      {
        input: { message: "Alice starts the weekly report." },
        hooks: {
          continue: defineHook({
            events: {
              "turn.settled"(_event, ctx) {
                settled += 1;
                if (settled === 1) ctx.continue("Keep going with the report.");
              },
            },
          }),
          sandbox: sandboxOnTurns(),
        },
        name: "idle-continue-in-process",
        sandboxIdle: { idleTimeoutMs: 0 },
      },
      async (session) => {
        await session.nextTurn();
        await session.nextTurn();
        await vi.waitFor(() =>
          expect(session.events()).toEqual(["definition", "start", "resume", "idle"]),
        );
      },
    );
  });

  it("skips onSessionIdle when a turn.settled hook ends the session with ctx.end()", async () => {
    await withSession(
      {
        input: { message: "Alice finishes the job." },
        hooks: {
          "finish-job": defineHook({
            events: {
              "turn.settled"(event, ctx) {
                if (event.data.outcome === "completed") ctx.end("Job completed.");
              },
            },
          }),
          sandbox: sandboxOnTurns(),
        },
        name: "idle-end-in-process",
        sandboxIdle: { idleTimeoutMs: 0 },
      },
      async (session) => {
        await session.nextUntil((event) => event.type === "session.ended");
        expect(session.events()).toEqual(["definition", "start", "end"]);
      },
    );
  });

  it("clears the marker when the stop fails, without retrying it", async () => {
    await withSession(
      {
        input: { message: "Alice opens the project notes." },
        hooks: { sandbox: sandboxOnTurns((turn) => turn === 1) },
        name: "idle-failed-stop-in-process",
        sandboxIdle: {
          idleTimeoutMs: 0,
          onSessionIdle: async () => {
            throw new Error("The sandbox service is unavailable.");
          },
        },
      },
      async (session) => {
        await session.nextTurn();
        await vi.waitFor(() => expect(session.events()).toEqual(["definition", "start", "idle"]));

        await session.send("Alice asks for a short greeting.");
        await session.nextTurn();
        await settle();

        expect(session.events()).toEqual(["definition", "start", "idle"]);
      },
    );
  });

  it("stops a sandbox that a cancelled turn opened", async () => {
    const opened = Promise.withResolvers<void>();
    await withSession(
      {
        agent: {
          definition: defineAgent({
            model: defineDynamic(() => ({
              model: markMockModel(
                new MockLanguageModelV4({
                  doStream: async ({ abortSignal }) =>
                    await new Promise<StreamResult>((_resolve, reject) => {
                      const abort = () =>
                        reject(abortSignal?.reason ?? new DOMException("Aborted", "AbortError"));
                      if (abortSignal?.aborted) abort();
                      else abortSignal?.addEventListener("abort", abort, { once: true });
                    }),
                  modelId: "scripted",
                  provider: "eve-test",
                }),
              ),
              modelContextWindowTokens: 200_000,
            })),
          }),
        },
        input: { message: "Alice starts a long data export." },
        hooks: {
          sandbox: defineHook({
            events: {
              async "model.started"(_event, ctx) {
                await ctx.getSandbox();
                opened.resolve();
              },
            },
          }),
        },
        name: "idle-cancelled-in-process",
        sandboxIdle: { idleTimeoutMs: 0 },
      },
      async (session) => {
        await opened.promise;
        await session.cancel();
        const turn = await session.nextTurn();

        expect(turn).toContainEqual(
          expect.objectContaining({
            type: "turn.settled",
            data: expect.objectContaining({ outcome: "cancelled" }),
          }),
        );
        await vi.waitFor(() => expect(session.events()).toEqual(["definition", "start", "idle"]));
      },
    );
  });

  it("stops a sandbox that a turn step opened before its completion was lost", async () => {
    let lost = false;
    await withSession(
      {
        input: { message: "Alice opens the project notes." },
        hooks: { sandbox: sandboxOnTurns((turn) => turn === 1) },
        name: "idle-recovered-in-process",
        sandboxIdle: { idleTimeoutMs: 0 },
        stepFaults: {
          loseCompletion: (step) => {
            if (lost || step.name !== "turnStep") return false;
            lost = true;
            return true;
          },
        },
      },
      async (session) => {
        await session.nextTurn();

        await vi.waitFor(() => expect(session.events()).toEqual(["definition", "start", "idle"]));
      },
    );
  });

  it("stops a prewarmed sandbox when no message arrives within the window", async () => {
    await withSession(
      {
        input: {},
        name: "idle-prewarmed-in-process",
        sandboxIdle: { idleTimeoutMs: 40 },
      },
      async (session) => {
        await vi.waitFor(() => expect(session.events()).toEqual(["definition", "start", "idle"]), {
          interval: 10,
          timeout: 5_000,
        });
      },
    );
  });

  it("stops a prewarmed sandbox after a first message that arrived while it was starting", async () => {
    const started = Promise.withResolvers<void>();
    await withSession(
      {
        beforeSandboxStart: () => started.promise,
        input: {},
        name: "idle-prewarm-race-in-process",
        sandboxIdle: { idleTimeoutMs: 40 },
      },
      async (session) => {
        await vi.waitFor(() => expect(session.events()).toEqual(["definition"]), {
          interval: 10,
          timeout: 5_000,
        });
        await session.send("Alice asks for a short greeting.");
        await session.nextTurn();
        started.resolve();

        await vi.waitFor(() => expect(session.events()).toEqual(["definition", "start", "idle"]), {
          interval: 10,
          timeout: 5_000,
        });
      },
    );
  });

  it("stops a sandbox that only a child sharing it opened, once the parent goes idle", async () => {
    await withSession(
      {
        agent: scriptedAgent((prompt, firstUser) => {
          if (firstUser.includes("CHILD:")) return textStreamResult("The report is exported.");
          if (!prompt.includes('"toolName":"agent"'))
            return toolCallsStreamResult([
              {
                input: JSON.stringify({ message: "CHILD: export the report" }),
                toolCallId: "call_agent",
                toolName: "agent",
              },
            ]);
          return textStreamResult("The report is ready.");
        }),
        input: { message: "Alice asks for the report export." },
        hooks: {
          "child-sandbox": defineHook({
            events: {
              async "turn.started"(_event, ctx) {
                if (ctx.session.parent !== undefined) await ctx.getSandbox();
              },
            },
          }),
        },
        name: "idle-shared-child-in-process",
        sandboxIdle: { idleTimeoutMs: 0 },
      },
      async (session) => {
        await session.nextTurn();

        await vi.waitFor(() => expect(session.events()).toEqual(["definition", "start", "idle"]), {
          interval: 10,
          timeout: 5_000,
        });
      },
    );
  });

  it("starts the idle window again after a turn that arrives inside it", async () => {
    const windowMs = 1_500;
    await withSession(
      {
        input: { message: "Alice opens the project notes." },
        hooks: { sandbox: sandboxOnTurns((turn) => turn === 1) },
        name: "idle-window-reset-in-process",
        sandboxIdle: { idleTimeoutMs: windowMs },
      },
      async (session) => {
        await session.nextTurn();
        await new Promise((resolve) => setTimeout(resolve, Math.floor(windowMs / 3)));
        await session.send("Alice asks for a short greeting.");
        await session.nextTurn();
        const secondTurnEndedAt = Date.now();

        await vi.waitFor(() => expect(session.events()).toEqual(["definition", "start", "idle"]), {
          interval: 10,
          timeout: 10_000,
        });
        expect(Date.now() - secondTurnEndedAt).toBeGreaterThanOrEqual(windowMs - 80);
      },
    );
  }, 30_000);

  it("keeps the sandbox running while a turn waits for an approval", async () => {
    await withSession(
      {
        agent: scriptedAgent((prompt) =>
          prompt.includes('"toolName":"deploy"')
            ? textStreamResult("Deployed.")
            : toolCallsStreamResult([
                { input: "{}", toolCallId: "call_deploy", toolName: "deploy" },
              ]),
        ),
        input: { message: "Alice asks to deploy the api service." },
        hooks: { sandbox: sandboxOnTurns() },
        tools: {
          deploy: defineTool({
            approval: { request: always() },
            description: "Deploy the service.",
            execute: async () => ({ deployed: true }),
            inputSchema: z.object({}).passthrough(),
          }),
        },
        name: "idle-approval-in-process",
        sandboxIdle: { idleTimeoutMs: 0 },
      },
      async (session) => {
        const asked = await session.nextUntil((event) => event.type === "interaction.opened");
        const opened = asked.at(-1);
        if (opened?.type !== "interaction.opened") throw new Error("No approval was requested.");
        await settle();
        expect(session.events()).toEqual(["definition", "start"]);

        await session.answer(opened.data.interactionId);
        await session.nextUntil((event) => event.type === "turn.settled");
        await vi.waitFor(() => expect(session.events()).toEqual(["definition", "start", "idle"]));
      },
    );
  });
});

describe("idle sandbox stop step", () => {
  it("aborts the provider call, returns, and clears the marker when the provider never finishes stopping", async () => {
    const called = Promise.withResolvers<AbortSignal | undefined>();
    const runtime = await createTestRuntime({
      sandboxIdle: {
        idleTimeoutMs: 0,
        onSessionIdle: async (_sessionId, signal) => {
          called.resolve(signal);
          await new Promise<never>(() => {});
        },
      },
    });
    await runtime.run(async () => {
      const serializedContext = {
        ...buildSerializedContext({ channelKind: "http" }),
        "eve.sessionId": "idle-stop-hung-provider",
      };
      const checkpoint: HarnessSession = {
        compaction: {},
        continuationToken: "idle-stop-hung-provider",
        history: [],
        sandboxState: { running: { idleTimeoutMs: 0 }, session: null },
        sessionId: serializedContext["eve.sessionId"],
      };
      const sessionState = createDurableSessionState({ session: checkpoint });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      const step = stopIdleSessionSandboxStep({ serializedContext, sessionState });
      const signal = await called.promise;
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(120_000);
      const { stateDelta } = await step;

      expect(signal?.aborted).toBe(true);
      const next = applyValueDelta(sessionState, stateDelta.sessionState);
      expect(readDurableSession(next).sandboxState).not.toHaveProperty("running");
      expect(runtime.sandboxEvents).toEqual([`idle:${checkpoint.sessionId}`]);
    });
  });

  it("keeps the session running when the step rejects, and tries again only after the next turn", async () => {
    const rawStepId: unknown = Reflect.get(stopIdleSessionSandboxStep, "stepId");
    const stepId = typeof rawStepId === "string" ? rawStepId : undefined;
    if (stepId === undefined) throw new Error("Expected stopIdleSessionSandboxStep.stepId.");
    const registeredSteps = (globalThis as Record<PropertyKey, unknown>)[
      Symbol.for("@workflow/core//registeredSteps")
    ] as Map<string, (...args: unknown[]) => Promise<unknown>> | undefined;
    const original = registeredSteps?.get(stepId);
    if (registeredSteps === undefined || original === undefined) {
      throw new Error(`Expected registered step "${stepId}".`);
    }
    const stopStep = { calls: 0, rejects: true };
    const wrapped = Object.assign(
      async (...args: unknown[]) => {
        stopStep.calls += 1;
        if (stopStep.rejects) throw new Error("The idle stop step failed.");
        return await original(...args);
      },
      { maxRetries: (original as { readonly maxRetries?: number }).maxRetries ?? 0 },
    );
    registeredSteps.set(stepId, wrapped);
    try {
      await withSession(
        {
          input: { message: "Alice opens the project notes." },
          hooks: { sandbox: sandboxOnTurns((turn) => turn === 1) },
          name: "idle-stop-rejected",
          sandboxIdle: { idleTimeoutMs: 0 },
        },
        async (session) => {
          await session.nextTurn();
          await vi.waitFor(() => expect(stopStep.calls).toBe(1));

          await session.cancel();
          await settle();
          expect(stopStep.calls).toBe(1);

          stopStep.rejects = false;
          await session.send("Alice asks for a short greeting.");
          await session.nextTurn();
          await vi.waitFor(() => expect(session.events()).toEqual(["definition", "start", "idle"]));
          expect(stopStep.calls).toBe(2);
        },
      );
    } finally {
      registeredSteps.set(stepId, original);
    }
  });
});
