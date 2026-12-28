// @linux-only: session prewarm semantics on Workflow; compiled from memory
import { describe, expect, it, vi } from "vitest";
import { startSessionOwner, waitForHook } from "#testing/workflow-test-helpers.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { captureTurnEvents } from "#testing/events.js";
import { buildSerializedContext, followUpSend } from "#testing/entry-test-helpers.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import { getWorld, resumeHook } from "#hosts/workflow/runtime/runtime.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { defineHook } from "#definitions/authoring/hook.js";

async function waitForPrewarmStep(runId: string): Promise<void> {
  const world = await getWorld();
  await vi.waitFor(
    async () => {
      const steps = await world.steps.list({ runId });
      const step = steps.data.find((entry) => entry.stepName.endsWith("//prewarmSessionStep"));
      expect(step?.status).toBe("completed");
      const events = await world.events.listByCorrelationId({
        correlationId: step!.stepId,
        resolveData: "none",
        runId,
      });
      expect(events.data.map((event) => event.eventType)).toContain("step_completed");
    },
    { timeout: 10_000 },
  );
}

function sandboxHook() {
  return defineHook({
    events: {
      async "turn.started"(_event, ctx) {
        await ctx.getSandbox();
      },
    },
  });
}

describe("session prewarmers", () => {
  it.each([
    { usage: "uses", hooks: { sandbox: sandboxHook() }, expected: ["resume"] },
    { usage: "never uses", hooks: undefined, expected: [] },
  ])("prewarms the sandbox before a turn that $usage it", async ({ hooks, expected }) => {
    const runtime = await createTestRuntime({
      agent: { name: "prewarm-sandbox" },
      ...(hooks !== undefined && { hooks }),
    });
    await runtime.run(async () => {
      const run = await startSessionOwner(workflowEntry, [
        {
          kind: "initial",
          sessionTimeoutMs: false,
          input: {},
          serializedContext: buildSerializedContext({ channelKind: "http" }),
        },
      ]);
      const stream = captureTurnEvents(run);
      const token = sessionInboxHookToken(sessionCommandHookToken(run.runId));
      const prewarmed = [`definition:${run.runId}`, `start:${run.runId}`];
      try {
        await waitForPrewarmStep(run.runId);
        expect(runtime.sandboxEvents).toEqual(prewarmed);
        await resumeHook(token, followUpSend("Alice opens the project notes.", "prewarm-first"));
        await stream.nextTurn();
        const afterTurn = [...prewarmed, ...expected.map((event) => `${event}:${run.runId}`)];
        expect(runtime.sandboxEvents).toEqual(afterTurn);
        await resumeHook(token, { deliveryId: "reset-delivery", kind: "reset" });
        await expect(run.returnValue).resolves.toEqual({ output: "" });
        expect(runtime.sandboxEvents).toEqual([...afterTurn, `end:${run.runId}`]);
        expect(runtime.sandboxCleanups).toEqual([run.runId]);
      } finally {
        stream.dispose();
        if ((await run.status) === "running") await run.cancel();
      }
    });
  });

  it("runs a first message sent while the sandbox starts without waiting, and cleans up after it", async () => {
    const started = Promise.withResolvers<void>();
    const runtime = await createTestRuntime({
      agent: { name: "prewarm-sandbox-race" },
      beforeSandboxStart: () => started.promise,
    });
    await runtime.run(async () => {
      const run = await startSessionOwner(workflowEntry, [
        {
          kind: "initial",
          sessionTimeoutMs: false,
          input: {},
          serializedContext: buildSerializedContext({ channelKind: "http" }),
        },
      ]);
      const stream = captureTurnEvents(run);
      const token = sessionInboxHookToken(sessionCommandHookToken(run.runId));
      try {
        await vi.waitFor(() => expect(runtime.sandboxEvents).toEqual([`definition:${run.runId}`]), {
          timeout: 10_000,
        });
        await resumeHook(token, followUpSend("Alice asks for a short greeting.", "prewarm-race"));
        const turn = await stream.nextTurn();
        expect(turn.some((event) => event.type === "content.completed")).toBe(true);
        expect(runtime.sandboxEvents).toEqual([`definition:${run.runId}`]);

        await resumeHook(token, { deliveryId: "reset-delivery", kind: "reset" });
        await vi
          .waitFor(() => expect(runtime.sandboxEvents).toContain(`end:${run.runId}`), {
            timeout: 2_000,
          })
          .catch(() => undefined);
        started.resolve();
        await expect(run.returnValue).resolves.toEqual({ output: "" });
        expect(runtime.sandboxEvents).toEqual([
          `definition:${run.runId}`,
          `start:${run.runId}`,
          `end:${run.runId}`,
        ]);
      } finally {
        started.resolve();
        stream.dispose();
        if ((await run.status) === "running") await run.cancel();
      }
    });
  });
});

describe("first turn abort hooks", () => {
  it.each([
    { firstMessage: undefined, start: "a prewarmed session" },
    { firstMessage: "Say hello.", start: "a session started with a message" },
  ])(
    "registers the abort hooks before the first message and reuses them for $start",
    async ({ firstMessage }) => {
      const runtime = await createTestRuntime({ agent: { name: "workflow-entry-turn-prewarm" } });

      await runtime.run(async () => {
        const run = await startSessionOwner(workflowEntry, [
          {
            kind: "initial",
            input: firstMessage === undefined ? {} : { message: firstMessage },
            serializedContext: buildSerializedContext({ channelKind: "http" }),
            sessionTimeoutMs: false,
          },
        ]);
        const stream = captureTurnEvents(run);
        const world = await getWorld();
        const inboxToken = sessionInboxHookToken(sessionCommandHookToken(run.runId));
        try {
          await waitForHook({ runId: run.runId }, { token: inboxToken });
          let turns = 0;
          if (firstMessage !== undefined) {
            await stream.nextTurn();
            turns++;
          }
          for (const message of ["Say hello.", "Say hello again."].slice(turns)) {
            await vi.waitFor(
              async () => {
                const hooks = (await world.hooks.list({ runId: run.runId })).data;
                expect(hooks.filter((hook) => hook.token.startsWith("abrt_"))).toHaveLength(2);
              },
              { timeout: 15_000 },
            );
            await resumeHook(inboxToken, followUpSend(message, `inline-turn-${turns}`));
            await stream.nextTurn();
            turns++;
          }

          const events = (
            await world.events.list({
              pagination: { limit: 1000 },
              resolveData: "all",
              runId: run.runId,
            })
          ).data;
          let abortHooks = 0;
          const seenTurnSteps = new Set<string>();
          const abortHooksBeforeEachTurn: number[] = [];
          for (const event of events) {
            if (event.eventType === "hook_created" && event.eventData.token.startsWith("abrt_")) {
              abortHooks++;
            }
            if (
              (event.eventType === "step_created" || event.eventType === "step_started") &&
              event.eventData?.stepName?.endsWith("turnStep") &&
              !seenTurnSteps.has(event.correlationId)
            ) {
              seenTurnSteps.add(event.correlationId);
              abortHooksBeforeEachTurn.push(abortHooks);
            }
          }
          expect(abortHooksBeforeEachTurn).toEqual([2, 2]);
          expect(abortHooks).toBe(2);
        } finally {
          stream.dispose();
          await run.cancel();
        }
      });
    },
  );
});

describe("controls before a prewarmed session's first message", () => {
  it("settles each one ignored, or failed when unknown, once the session has started", async () => {
    const runtime = await createTestRuntime({ agent: { name: "prewarmed-controls" } });

    await runtime.run(async () => {
      const run = await startSessionOwner(workflowEntry, [
        {
          kind: "initial",
          input: {},
          serializedContext: buildSerializedContext({ channelKind: "http" }),
          sessionTimeoutMs: false,
        },
      ]);
      const stream = captureTurnEvents(run);
      const inboxToken = sessionInboxHookToken(sessionCommandHookToken(run.runId));
      try {
        await waitForHook({ runId: run.runId }, { token: inboxToken });
        const controls = ["cancel", "clear", "compact"] as const;
        for (const kind of controls) await resumeHook(inboxToken, { deliveryId: kind, kind });
        await resumeHook(inboxToken, { deliveryId: "unknown", kind: "from-the-future" });
        await resumeHook(inboxToken, followUpSend("Say hello.", "first-message"));
        const settled = new Set<string>();
        const events = await stream.nextUntil((event) => {
          if (event.type === "delivery.settled") settled.add(event.data.deliveryId);
          return [...controls, "unknown", "first-message"].every((id) => settled.has(id));
        });

        expect(events[0]?.type).toBe("session.started");
        for (const deliveryId of controls) {
          expect(events).toContainEqual(
            expect.objectContaining({
              type: "delivery.settled",
              data: expect.objectContaining({ deliveryId, outcome: "ignored" }),
            }),
          );
        }
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "delivery.settled",
            data: expect.objectContaining({ deliveryId: "unknown", outcome: "failed" }),
          }),
        );
        expect(events.some((event) => event.type === "context.started")).toBe(false);
      } finally {
        stream.dispose();
        await run.cancel();
      }
    });
  });
});
