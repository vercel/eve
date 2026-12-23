import { describe, expect, it } from "vitest";
import { z } from "zod";

import { AuthKey } from "#context/keys.js";
import { defineInternalHarness } from "#shared/harness-definition.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { parkDetachedStep, type ContinuationDriver } from "#execution/core/continuation-driver.js";
import { runCoreStep } from "#execution/core/core-step.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { writeTurnState } from "#harness/session-machine/state.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createResumableToolDriver, defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { nextTaskHold } from "#kernel/session-state.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { withOpenTurn } from "#testing/session-machine.js";

describe("kernel continuation dispatch", () => {
  it.each([
    { action: "cancel", input: { message: "Stop the pending job" } },
    { action: "resume", input: undefined },
  ])("reports a missing driver when asked to $action persisted work", async ({ input }) => {
    const { model } = createScriptedModel([]);
    const core = createCoreAgent({ model });
    const key = { sequence: 1, stepIndex: 0, turnId: "turn-1" };
    const session = writeTurnState(
      withOpenTurn(
        { compaction: {}, continuationToken: "tok", history: [], sessionId: "session-1" },
        key,
      ),
      {
        batches: [
          {
            assistant: [],
            key,
            work: {
              "job-1": {
                call: { input: {}, toolName: "job" },
                phase: {
                  driver: { kind: "removed-driver", onSteer: "cancel", state: {}, version: 1 },
                  kind: "running_driver",
                },
              },
            },
          },
        ],
        remembered: {},
      },
    );
    let reads = 0;
    await expect(
      runCoreStep({
        harness: core.harness,
        input,
        now: () => {
          if (++reads > 100) throw new Error("The kernel did not stop dispatching the same work.");
          return 0;
        },
        resolveModel: core.resolveModel,
        session,
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/removed-driver.*job-1/),
      name: "MissingContinuationDriverError",
    });
  });

  it("does not advertise canBackground without onDetach and honors fallback keep when a driver omits detach", async () => {
    const noDetachTool = defineResumableTool({
      canBackground: true,
      description: "Wait tool without onDetach.",
      inputSchema: z.object({}),
      resume: (state) => ({ done: state }),
      start: () => ({ state: { ok: true }, wait: { wakeAt: 10_000 } }),
    });
    const driver = createResumableToolDriver();
    const started = driver.start?.({
      callId: "c-no-detach",
      definition: noDetachTool as never,
      event: { sequence: 0, stepIndex: 0, turnId: "turn-1" },
      input: {},
      toolName: "no_detach",
    });
    expect(started?.canBackground).toBeUndefined();

    let cancelled = false;
    const customDriver: ContinuationDriver = {
      async cancel() {
        cancelled = true;
      },
      inspect(_rt, store) {
        return (store.view().turn.continuations ?? []).map(({ state: _s, ...summary }) => summary);
      },
      kind: "custom-no-detach",
      async resume(_rt, store) {
        return { outcome: { kind: "waiting", wakeAt: 10_000 }, session: store.session() };
      },
      start() {
        return undefined;
      },
    };
    const seenCanBackground: boolean[] = [];
    const { model } = createScriptedModel(["kept"]);
    const core = createCoreAgent({
      harness: defineInternalHarness({
        steerWork: (ctx) => {
          seenCanBackground.push(ctx.canBackground);
          return { action: "background", fallback: "keep" };
        },
      }),
      model,
    });
    const key = { sequence: 1, stepIndex: 0, turnId: "turn-1" };
    const session = writeTurnState(
      withOpenTurn(
        { compaction: {}, continuationToken: "tok", history: [], sessionId: "session-keep" },
        key,
      ),
      {
        batches: [
          {
            assistant: [],
            key,
            work: {
              "job-custom": {
                call: { input: {}, toolName: "custom_job" },
                phase: {
                  driver: {
                    canBackground: true,
                    kind: "custom-no-detach",
                    onSteer: "cancel",
                    state: {},
                    version: 1,
                    waiting: { wakeAt: 10_000 },
                  },
                  kind: "running_driver",
                },
              },
            },
          },
        ],
        remembered: {},
      },
    );

    const res = await runCoreStep({
      continuations: [customDriver],
      harness: core.harness,
      input: { message: "Steer while running" },
      now: () => 1_000,
      resolveModel: core.resolveModel,
      session,
    });
    expect(seenCanBackground).toEqual([false]);
    expect(cancelled).toBe(false);
    expect(res.outcome.kind).toBe("waiting");
  });

  it("counts cached background decisions toward MAX_WORKING_TASKS on a second resolveSteerActions pass", async () => {
    const detached31 = Array.from({ length: 31 }, (_, i) => ({
      callId: `bg-${i}`,
      detached: true as const,
      kind: "custom-detach",
      onSteer: "keep" as const,
      state: {},
      task: {
        holdsTurn: true,
        status: "working" as const,
        taskId: `task-${i}`,
        taskKind: "tool" as const,
        toolName: "bg_tool",
      },
      version: 1,
      waiting: { wakeAt: 50_000 },
    }));
    const detachedIds: string[] = [];
    const cancelledIds: string[] = [];
    const customDriver: ContinuationDriver = {
      async cancel(_rt, store, callId) {
        cancelledIds.push(callId);
        const turn = store.view().turn;
        store.setSession(
          writeTurnState(store.session(), {
            ...turn,
            batches: turn.batches
              .map((b) => {
                if (!(callId in b.work)) return b;
                const { [callId]: _removed, ...rest } = b.work;
                return { ...b, work: rest };
              })
              .filter((b) => Object.keys(b.work).length > 0),
          }),
        );
      },
      async detach(_rt, store, callId) {
        detachedIds.push(callId);
        const turn = store.view().turn;
        store.setSession(
          writeTurnState(store.session(), {
            ...turn,
            batches: turn.batches
              .map((b) => {
                if (!(callId in b.work)) return b;
                const { [callId]: _removed, ...rest } = b.work;
                return { ...b, work: rest };
              })
              .filter((b) => Object.keys(b.work).length > 0),
            detached: [
              ...(turn.detached ?? []),
              {
                callId,
                detached: true,
                kind: "custom-detach",
                onSteer: "keep",
                state: {},
                task: {
                  holdsTurn: true,
                  status: "working",
                  taskId: `detached-${callId}`,
                  taskKind: "tool",
                  toolName: "fg_tool",
                },
                version: 1,
                waiting: { wakeAt: 50_000 },
              },
            ],
          }),
        );
      },
      inspect(_rt, store) {
        return (store.view().turn.continuations ?? []).map(({ state: _s, ...summary }) => summary);
      },
      kind: "custom-detach",
      async resume(_rt, store) {
        return { outcome: { kind: "waiting", wakeAt: 50_000 }, session: store.session() };
      },
      start() {
        return undefined;
      },
    };
    const seenCounts: number[] = [];
    const { model } = createScriptedModel(["handled"]);
    const core = createCoreAgent({
      harness: defineInternalHarness({
        steerWork: (ctx) => {
          seenCounts.push(ctx.workingTaskCount);
          return { action: "background", fallback: "cancel" };
        },
      }),
      model,
    });
    const key = { sequence: 1, stepIndex: 0, turnId: "turn-1" };
    const session = writeTurnState(
      withOpenTurn(
        { compaction: {}, continuationToken: "tok", history: [], sessionId: "session-cap" },
        key,
      ),
      {
        batches: [
          {
            assistant: [],
            key,
            work: {
              "fg-a": {
                call: { input: {}, toolName: "fg_tool" },
                phase: {
                  driver: {
                    canBackground: true,
                    kind: "custom-detach",
                    onSteer: "cancel",
                    state: {},
                    version: 1,
                    waiting: { wakeAt: 50_000 },
                  },
                  kind: "running_driver",
                },
              },
              "fg-b": {
                call: { input: {}, toolName: "fg_tool" },
                phase: {
                  driver: {
                    canBackground: true,
                    kind: "custom-detach",
                    onSteer: "cancel",
                    state: {},
                    version: 1,
                    waiting: { wakeAt: 50_000 },
                  },
                  kind: "running_driver",
                },
              },
            },
          },
        ],
        detached: detached31,
        remembered: {},
      },
    );

    await runCoreStep({
      continuations: [customDriver],
      harness: core.harness,
      input: { message: "Steer at cap" },
      now: () => 1_000,
      resolveModel: core.resolveModel,
      session,
    });
    expect(seenCounts).toEqual([31, 32]);
    expect(detachedIds).toEqual(["fg-a"]);
    expect(cancelledIds).toEqual(["fg-b"]);
  });

  it("parkDetachedStep returns continue when a detached sibling continuation is still runnable even with nextTaskHold active", () => {
    const key = { sequence: 1, stepIndex: 0, turnId: "turn-1" };
    let session = writeTurnState(
      withOpenTurn(
        {
          compaction: {},
          continuationToken: "tok",
          history: [],
          sessionId: "session-detached-sib",
        },
        key,
      ),
      {
        batches: [
          {
            assistant: [],
            key,
            owner: "cm-root",
            work: {
              "child-parked": {
                call: { input: {}, toolName: "sleep" },
                phase: {
                  driver: {
                    kind: "builtin-durable",
                    onSteer: "keep",
                    state: {},
                    version: 1,
                    waiting: { wakeAt: 60_000 },
                  },
                  kind: "running_driver",
                },
              },
              "child-runnable": {
                call: { input: {}, toolName: "work" },
                phase: {
                  driver: {
                    kind: "builtin-durable",
                    onSteer: "keep",
                    state: {},
                    version: 1,
                  },
                  kind: "running_driver",
                },
              },
            },
          },
        ],
        detached: [
          {
            callId: "cm-root",
            detached: true,
            kind: "builtin-durable",
            onSteer: "keep",
            state: {},
            task: {
              holdsTurn: true,
              status: "working",
              taskId: "cm-root",
              taskKind: "tool",
              toolName: "execute",
            },
            version: 1,
            waiting: { hookTokens: ["batch:cm-root"] },
          },
        ],
        remembered: {},
      },
    );
    session = {
      ...session,
      state: nextTaskHold.write(session.state, { taskIds: ["cm-root"], turnId: "turn-1" }),
    };

    const rt = { config: { now: () => 1_000 } } as never;
    const store = {
      session: () => session,
      view: () => sessionView(storedProjection(session.state), session.state),
    } as never;

    expect(parkDetachedStep(rt, store, 60_000).outcome).toEqual({ kind: "continue" });

    const allParkedTurn = sessionView(storedProjection(session.state), session.state).turn;
    const bothParked = writeTurnState(session, {
      ...allParkedTurn,
      batches: allParkedTurn.batches.map((batch) => ({
        ...batch,
        work: {
          ...batch.work,
          "child-runnable": {
            call: { input: {}, toolName: "work" },
            phase: {
              driver: {
                kind: "builtin-durable",
                onSteer: "keep",
                state: {},
                version: 1,
                waiting: { wakeAt: 40_000 },
              },
              kind: "running_driver",
            },
          },
        },
      })),
    });
    const bothParkedStore = {
      session: () => bothParked,
      view: () => sessionView(storedProjection(bothParked.state), bothParked.state),
    } as never;

    expect(parkDetachedStep(rt, bothParkedStore, 60_000).outcome).toEqual({
      hold: { kind: "tasks", taskIds: ["cm-root"] },
      kind: "waiting",
      wakeAt: 40_000,
    });
  });

  it("prefers queued cross-principal steer auth over an answer-only input.auth for steerWork", async () => {
    const alice = {
      attributes: {},
      authenticator: "oauth",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "oauth",
      principalId: "bob",
      principalType: "user" as const,
    };
    const observed: { readonly incomingId?: string; readonly isCrossPrincipal: boolean }[] = [];
    const customDriver: ContinuationDriver = {
      cancel: async () => {},
      detach: async () => {},
      inspect: (_rt, store) => store.view().turn.continuations ?? [],
      kind: "custom-detach",
      resume: async (_rt, store) => ({ outcome: { kind: "continue" }, session: store.session() }),
    };
    const core = createCoreAgent({
      defaultTools: false,
      harness: defineInternalHarness({
        steerWork: (ctx) => {
          observed.push({
            incomingId: ctx.incomingAuth?.principalId,
            isCrossPrincipal: ctx.isCrossPrincipal,
          });
          return "keep";
        },
      }),
      instructions: "Test queued steer auth.",
      model: createScriptedModel(["Done."]).model,
      name: "queued-steer-auth",
    });

    const key = { sequence: 0, stepIndex: 0, turnId: "turn_0" };
    const session = writeTurnState(
      withOpenTurn(
        { compaction: {}, continuationToken: "tok", history: [], sessionId: "session-auth" },
        key,
      ),
      {
        batches: [
          {
            assistant: [],
            key,
            work: {
              "fg-1": {
                call: { input: {}, toolName: "fg_tool" },
                phase: {
                  driver: {
                    canBackground: true,
                    kind: "custom-detach",
                    onSteer: "cancel",
                    state: {},
                    version: 1,
                    waiting: { wakeAt: 50_000 },
                  },
                  kind: "running_driver",
                },
              },
            },
          },
        ],
        queued: { auth: bob, message: "Bob's queued steer" },
        remembered: {},
      },
    );

    await runCoreStep({
      continuations: [customDriver],
      harness: core.harness,
      input: { auth: alice },
      now: () => 1_000,
      resolveModel: core.resolveModel,
      serializedContext: { [AuthKey.name]: alice },
      session,
    });
    expect(observed).toEqual([{ incomingId: "bob", isCrossPrincipal: true }]);
  });
});
