import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createCoreSession, memory } from "#embed/core-session.js";
import { createInteractionTimeoutHarness } from "#execution/core/interaction-timeout-harness.js";
import { attributeAnswers } from "#execution/session/answer-caller.js";
import { codeModeHarness, PROGRAM_STEERED_MESSAGE } from "#execution/code-mode/harness.js";
import { createBackgroundTasksHarness } from "#execution/tasks/harness.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { readTurnState } from "#harness/session-machine/state.js";
import { ownOpenRequestIds, storedProjection } from "#harness/session-machine/view.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { parseSessionRecord, sessionStorageKey } from "#hosts/fenced/session-record.js";
import { workflowSandboxModule } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import { installWorkflowSandboxModule } from "#shared/workflow-sandbox.js";
import { TASK_CANCEL_TOOL_NAME } from "#protocol/task-tools.js";
import {
  defineHarness,
  defineInternalHarness,
  type HarnessSteerWorkContext,
  type SteerWorkDecision,
} from "#shared/harness-definition.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { gate } from "#testing/core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { always, steered } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

installWorkflowSandboxModule(workflowSandboxModule);

const aliceAuth: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user",
};

const bobAuth: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "bob",
  principalType: "user",
};

const emptySchema = z.object({});

async function readRecord(session: ReturnType<typeof createCoreSession>) {
  const stored = await session.storage.get(sessionStorageKey(session.sessionId));
  return parseSessionRecord(stored!.value);
}

describe("code-mode detach-on-steer", () => {
  it("preserves default abort-on-steer when no steerWork policy is mounted", async () => {
    const step1Entered = gate();
    const releaseStep1 = gate();
    let step2Calls = 0;
    const prompts: string[] = [];
    const seenEvents: { readonly data: Record<string, unknown>; readonly type: string }[] = [];

    const session = createCoreSession({
      agent: {
        harness: { replace: defineHarness([createBackgroundTasksHarness(), codeModeHarness()]) },
        instructions: "Run workflow.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: {
                id: "cm-default",
                input: {
                  js: `
                    const first = await tools.step1({});
                    const second = await tools.step2({});
                    return { first, second };
                  `,
                },
                name: "workflow",
              },
            };
          }
          return "Cancelled as requested.";
        }).model,
        name: "cm-default-cancel",
        tools: {
          step1: defineTool({
            description: "Step 1.",
            execute: async () => {
              step1Entered.open();
              await releaseStep1.wait;
              return { ok: 1 };
            },
            inputSchema: emptySchema,
          }),
          step2: defineTool({
            description: "Step 2.",
            execute: async () => {
              step2Calls += 1;
              return { ok: 2 };
            },
            inputSchema: emptySchema,
          }),
        },
      },
      onEvent: (publication) => {
        if (Array.isArray(publication)) {
          for (const frame of publication) {
            seenEvents.push({ data: frame.data as Record<string, unknown>, type: frame.type });
          }
        }
      },
      storage: memory(),
    });

    const first = session.send("Run both steps.");
    await step1Entered.wait;
    const steer = session.send("Stop now.");
    releaseStep1.open();
    const [firstResult, steerResult] = await Promise.all([first, steer]);

    expect(firstResult.settledTurn?.output ?? steerResult.settledTurn?.output).toBe(
      "Cancelled as requested.",
    );
    expect(step2Calls).toBe(0);
    expect(prompts[1]).toContain(PROGRAM_STEERED_MESSAGE);
    expect(seenEvents.some((e) => e.type === "task.started")).toBe(false);
  });

  it("detaches between QuickJS rounds with foreground-first model reply and zero replay of settled calls", async () => {
    const step1Entered = gate();
    const releaseStep1 = gate();
    let step1Calls = 0;
    let step2Calls = 0;
    const timeline: string[] = [];
    const prompts: string[] = [];
    const steerContexts: HarnessSteerWorkContext[] = [];
    const seenEvents: { readonly data: Record<string, unknown>; readonly type: string }[] = [];
    let clock = 10_000;

    const steerHarness = defineHarness({
      steerWork: (ctx): SteerWorkDecision => {
        steerContexts.push(ctx);
        return "background";
      },
    });

    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), codeModeHarness(), steerHarness]),
        instructions: "Run workflow.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            timeline.push("model:1");
            return {
              toolCall: {
                id: "cm-rounds",
                input: {
                  js: `
                    const first = await tools.step1({});
                    const second = await tools.step2({ prev: first.tag });
                    return { first, second };
                  `,
                },
                name: "workflow",
              },
            };
          }
          if (n === 2) {
            timeline.push("model:2-interim");
            return "Moved the workflow to the background while answering you.";
          }
          timeline.push("model:3-final");
          return "Detached workflow finished!";
        }).model,
        name: "cm-detach-rounds",
        tools: {
          step1: defineTool({
            description: "Step 1.",
            execute: async () => {
              step1Calls += 1;
              timeline.push("tool:step1-start");
              step1Entered.open();
              await releaseStep1.wait;
              timeline.push("tool:step1-end");
              return { tag: "from-step1" };
            },
            inputSchema: emptySchema,
          }),
          step2: defineTool({
            description: "Step 2.",
            execute: async (input) => {
              step2Calls += 1;
              timeline.push("tool:step2");
              return { received: input.prev };
            },
            inputSchema: z.object({ prev: z.string() }),
          }),
        },
      },
      now: () => clock,
      onEvent: (publication) => {
        if (Array.isArray(publication)) {
          for (const frame of publication) {
            seenEvents.push({ data: frame.data as Record<string, unknown>, type: frame.type });
          }
        }
      },
      storage: memory(),
    });

    const first = session.send("Run both steps.");
    await step1Entered.wait;
    clock += 250;
    const steer = session.send("Quick question while that runs.");
    await session.storage.get(sessionStorageKey(session.sessionId));
    releaseStep1.open();
    const [firstResult, steerResult] = await Promise.all([first, steer]);

    expect(firstResult.status === "idle" || steerResult.status === "idle").toBe(true);
    expect(firstResult.settledTurn?.output ?? steerResult.settledTurn?.output).toBe(
      "Detached workflow finished!",
    );
    expect(steerContexts).toHaveLength(1);
    expect(steerContexts[0]).toMatchObject({
      callId: "cm-rounds",
      canBackground: true,
      elapsedMs: 250,
      kind: "resumable",
      toolName: "workflow",
      workingTaskCount: 0,
    });
    expect(step1Calls).toBe(1);
    expect(step2Calls).toBe(1);
    expect(timeline.indexOf("model:2-interim")).toBeLessThan(timeline.indexOf("tool:step2"));
    expect(timeline.indexOf("tool:step2")).toBeLessThan(timeline.indexOf("model:3-final"));
    expect(prompts[1]).toContain("Started task cm-rounds");
    expect(prompts[1]).toContain("Quick question while that runs.");
    expect(prompts[2]).toContain("<task_result");
    expect(prompts[2]).toContain("from-step1");
    expect(seenEvents.some((e) => e.type === "task.started" && e.data.taskId === "cm-rounds")).toBe(
      true,
    );
    expect(
      seenEvents.some(
        (e) =>
          e.type === "task.ended" &&
          e.data.taskId === "cm-rounds" &&
          e.data.outcome === "completed",
      ),
    ).toBe(true);
  });

  it("preserves and resumes an active inner child batch when steered while parked on an async tool", async () => {
    let clock = 20_000;
    let sleeperStarts = 0;
    let step2Calls = 0;
    const prompts: string[] = [];

    const sleeper = defineResumableTool<
      { readonly label: string },
      { readonly label: string },
      { readonly done: string }
    >({
      description: "Sleeps durably until wakeAt.",
      inputSchema: {
        additionalProperties: false,
        properties: { label: { type: "string" } },
        required: ["label"],
        type: "object",
      },
      onSteer: "cancel",
      resume: (state) => ({ done: { done: `slept:${state.label}` } }),
      start: (input, ctx) => {
        sleeperStarts += 1;
        return {
          state: { label: input.label },
          wait: { wakeAt: ctx.now() + 5_000 },
        };
      },
    });

    const steerHarness = defineHarness({
      steerWork: (): SteerWorkDecision => "background",
    });

    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), codeModeHarness(), steerHarness]),
        instructions: "Run workflow.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: {
                id: "cm-child-batch",
                input: {
                  js: `
                    const waited = await tools.sleeper({ label: "job-a" });
                    const after = await tools.step2({ from: waited.done });
                    return { after, waited };
                  `,
                },
                name: "workflow",
              },
            };
          }
          if (n === 2) return "Answered while the child batch sleeps.";
          return "Child batch resumed and completed!";
        }).model,
        name: "cm-child-batch-detach",
        tools: {
          sleeper,
          step2: defineTool({
            description: "Step 2.",
            execute: async (input) => {
              step2Calls += 1;
              return { final: input.from };
            },
            inputSchema: z.object({ from: z.string() }),
          }),
        },
      },
      now: () => clock,
      storage: memory(),
    });

    const parked = await session.send("Start sleeping workflow.");
    expect(parked.status).toBe("parked");
    expect(sleeperStarts).toBe(1);

    clock += 1_000;
    const steeredReply = await session.send("How is it going?");
    expect(steeredReply.status).toBe("parked");
    expect(steeredReply.wakeAt).toBe(25_000);
    expect(prompts[1]).toContain("Started task cm-child-batch");
    expect(step2Calls).toBe(0);

    const record = await readRecord(session);
    const turnState = readTurnState(record.state);
    expect(turnState.detached).toHaveLength(1);
    expect(turnState.detached?.[0]?.callId).toBe("cm-child-batch");
    expect(turnState.detached?.[0]?.waiting).toEqual({
      hookTokens: ["batch:cm-child-batch"],
    });
    expect(turnState.batches.some((b) => b.owner === "cm-child-batch")).toBe(true);

    clock += 5_000;
    const woke = await session.wake();
    expect(woke?.status).toBe("idle");
    expect(woke?.settledTurn?.output).toBe("Child batch resumed and completed!");
    expect(sleeperStarts).toBe(1);
    expect(step2Calls).toBe(1);
    expect(prompts[2]).toContain("<task_result");
    expect(prompts[2]).toContain("slept:job-a");
  });

  it("does not freeze the parent turn on a detached inner approval opened after detach and resumes on approval", async () => {
    const step1Entered = gate();
    const releaseStep1 = gate();
    const prompts: string[] = [];
    let gatedRuns = 0;

    const steerHarness = defineHarness({
      steerWork: (): SteerWorkDecision => "background",
    });

    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), codeModeHarness(), steerHarness]),
        instructions: "Run workflow.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: {
                id: "cm-post-approval",
                input: {
                  js: `
                    await tools.step1({});
                    const res = await tools.gated({ item: "deploy" });
                    return res;
                  `,
                },
                name: "workflow",
              },
            };
          }
          if (n === 2) return "Backgrounded your workflow.";
          if (n === 3) return "Sunny and 72F!";
          return "Deploy approved and finished!";
        }).model,
        name: "cm-detached-post-approval",
        tools: {
          gated: defineTool({
            approval: always(),
            description: "Requires approval.",
            execute: async (input) => {
              gatedRuns += 1;
              return { deployed: input.item };
            },
            inputSchema: z.object({ item: z.string() }),
          }),
          step1: defineTool({
            description: "Step 1.",
            execute: async () => {
              step1Entered.open();
              await releaseStep1.wait;
              return { ok: true };
            },
            inputSchema: emptySchema,
          }),
        },
      },
      storage: memory(),
    });

    const first = session.send("Run deploy workflow.");
    await step1Entered.wait;
    const steer = session.send("Detach that for now.");
    releaseStep1.open();
    const [firstResult, steerResult] = await Promise.all([first, steer]);

    expect(firstResult.status).toBe("parked");
    expect(steerResult.status).toBe("parked");

    const record = await readRecord(session);
    const view = sessionView(storedProjection(record.state), record.state);
    expect(ownOpenRequestIds(view).size).toBe(0);
    const openApproval = Object.values(view.projection.view.interactions).find(
      (row) => row.status === "open" && row.request.kind === "approval",
    );
    expect(openApproval).toBeDefined();

    const chatReply = await session.send("What is the weather?");
    expect(chatReply.status).toBe("parked");
    expect(prompts[2]).toContain("What is the weather?");
    expect(prompts[2]).toContain('status=\\"waiting_on_person\\"');
    expect(prompts[2]).not.toContain("awaiting approval and have not executed");

    const afterChat = await readRecord(session);
    expect(
      storedProjection(afterChat.state).view.interactions[openApproval!.interactionId]?.status,
    ).toBe("open");

    const approved = await session.answer(openApproval!.interactionId, { optionId: "approve" });
    expect(approved.status).toBe("idle");
    expect(approved.settledTurn?.output).toBe("Deploy approved and finished!");
    expect(gatedRuns).toBe(1);
    expect(prompts[3]).toContain("<task_result");
    expect(prompts[3]).toContain("deploy");
  });

  it("schedules and fires expiry for a detached Code Mode inner approval without another message", async () => {
    let clock = Date.parse("2026-12-23T12:00:00.000Z");
    const prompts: string[] = [];
    let gatedRuns = 0;

    const steerHarness = defineHarness({
      steerWork: (): SteerWorkDecision => "background",
    });

    const session = createCoreSession({
      agent: {
        harness: defineHarness([
          createBackgroundTasksHarness(),
          codeModeHarness(),
          steerHarness,
          createInteractionTimeoutHarness({ approvalMs: 30_000 }),
        ]),
        instructions: "Run workflow.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: {
                id: "cm-expire-approval",
                input: {
                  js: `
                    try {
                      return await tools.gated({ item: "deploy" });
                    } catch (err) {
                      return { caught: String(err?.message ?? err) };
                    }
                  `,
                },
                name: "workflow",
              },
            };
          }
          if (n === 2) return "Backgrounded your approval-gated workflow.";
          return "Detached workflow finished after approval timeout.";
        }).model,
        name: "cm-detached-approval-expiry",
        tools: {
          gated: defineTool({
            approval: always(),
            description: "Requires approval.",
            execute: async (input) => {
              gatedRuns += 1;
              return { deployed: input.item };
            },
            inputSchema: z.object({ item: z.string() }),
          }),
        },
      },
      now: () => clock,
      storage: memory(),
    });

    const parked = await session.send("Run deploy workflow.");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(clock + 30_000);

    clock += 1_000;
    const steered = await session.send("Background that while I check something.");
    expect(steered.status).toBe("parked");
    expect(steered.wakeAt).toBe(Date.parse("2026-12-23T12:00:30.000Z"));

    const record = await readRecord(session);
    const view = sessionView(storedProjection(record.state), record.state);
    expect(ownOpenRequestIds(view).size).toBe(0);
    const openApproval = Object.values(view.projection.view.interactions).find(
      (row) => row.status === "open" && row.request.kind === "approval",
    );
    expect(openApproval?.request.expiresAt).toBe("2026-12-23T12:00:30.000Z");

    clock = Date.parse("2026-12-23T12:00:30.000Z");
    const woke = await session.wake();
    expect(woke?.status).toBe("idle");
    expect(woke?.settledTurn?.output).toBe("Detached workflow finished after approval timeout.");
    expect(gatedRuns).toBe(0);
    const settledRecord = await readRecord(session);
    expect(
      storedProjection(settledRecord.state).view.interactions[openApproval!.interactionId]?.outcome,
    ).toBe("expired");
    expect(prompts[2]).toContain("<task_result");
    expect(prompts[2]).toContain("Interaction timed out");
  });

  it("detaches a foreground Code Mode call that already has an open inner approval without freezing or withdrawing it", async () => {
    const prompts: string[] = [];
    let gatedRuns = 0;

    const steerHarness = defineHarness({
      steerWork: (): SteerWorkDecision => "background",
    });

    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), codeModeHarness(), steerHarness]),
        instructions: "Run workflow.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: {
                id: "cm-pre-approval",
                input: { js: `return await tools.gated({ item: "release" });` },
                name: "workflow",
              },
            };
          }
          if (n === 2) return "I kept that approval open in the background while answering you.";
          return "Pre-detach approval completed!";
        }).model,
        name: "cm-detached-pre-approval",
        tools: {
          gated: defineTool({
            approval: always(),
            description: "Requires approval.",
            execute: async (input) => {
              gatedRuns += 1;
              return { released: input.item };
            },
            inputSchema: z.object({ item: z.string() }),
          }),
        },
      },
      storage: memory(),
    });

    const parked = await session.send("Run release.");
    expect(parked.status).toBe("parked");
    expect(parked.openInteractionIds).toHaveLength(1);
    const interactionId = parked.openInteractionIds[0]!;

    const steeredReply = await session.send("Unrelated question.");
    expect(steeredReply.status).toBe("parked");
    expect(prompts[1]).toContain("Started task cm-pre-approval");
    expect(prompts[1]).toContain("Unrelated question.");

    const record = await readRecord(session);
    const view = sessionView(storedProjection(record.state), record.state);
    expect(ownOpenRequestIds(view).size).toBe(0);
    expect(view.projection.view.interactions[interactionId]?.status).toBe("open");

    const approved = await session.answer(interactionId, { optionId: "approve" });
    expect(approved.status).toBe("idle");
    expect(approved.settledTurn?.output).toBe("Pre-detach approval completed!");
    expect(gatedRuns).toBe(1);
    expect(prompts[2]).toContain("<task_result");
    expect(prompts[2]).toContain("release");
  });

  it("cancels detached Code Mode owned child batch and withdraws open inner approval via eve__task_cancel", async () => {
    const prompts: string[] = [];
    const seenEvents: { readonly data: Record<string, unknown>; readonly type: string }[] = [];

    const steerHarness = defineHarness({
      steerWork: (): SteerWorkDecision => "background",
    });

    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), codeModeHarness(), steerHarness]),
        instructions: "Run workflow.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: {
                id: "cm-cancel-tool",
                input: { js: `return await tools.gated({ item: "danger" });` },
                name: "workflow",
              },
            };
          }
          if (n === 2) {
            return {
              toolCall: {
                id: "cancel-call",
                input: { taskId: "cm-cancel-tool" },
                name: TASK_CANCEL_TOOL_NAME,
              },
            };
          }
          return "Cancelled the background workflow.";
        }).model,
        name: "cm-task-cancel",
        tools: {
          gated: defineTool({
            approval: always(),
            description: "Requires approval.",
            execute: async () => ({ ok: true }),
            inputSchema: z.object({ item: z.string() }),
          }),
        },
      },
      onEvent: (publication) => {
        if (Array.isArray(publication)) {
          for (const frame of publication) {
            seenEvents.push({ data: frame.data as Record<string, unknown>, type: frame.type });
          }
        }
      },
      storage: memory(),
    });

    const parked = await session.send("Run gated workflow.");
    expect(parked.status).toBe("parked");
    const interactionId = parked.openInteractionIds[0]!;

    const cancelled = await session.send("Actually cancel that workflow.");
    expect(cancelled.status).toBe("idle");
    expect(cancelled.settledTurn?.output).toBe("Cancelled the background workflow.");

    const record = await readRecord(session);
    const turnState = readTurnState(record.state);
    expect(turnState.detached ?? []).toHaveLength(0);
    expect(turnState.batches).toHaveLength(0);
    expect(storedProjection(record.state).view.interactions[interactionId]?.status).toBe("settled");
    expect(
      seenEvents.some(
        (e) =>
          e.type === "task.ended" &&
          e.data.taskId === "cm-cancel-tool" &&
          e.data.outcome === "cancelled",
      ),
    ).toBe(true);
  });

  it("cancels detached Code Mode child batch, calls inner onCancel, and withdraws interactions on session.cancel()", async () => {
    let clock = 30_000;
    let innerCancelled = false;

    const sleeper = defineResumableTool<Record<string, never>, { readonly token: string }, string>({
      description: "Sleeps durably.",
      inputSchema: { additionalProperties: false, properties: {}, type: "object" },
      onCancel: () => {
        innerCancelled = true;
      },
      onSteer: "cancel",
      resume: () => ({ done: "done" }),
      start: (_input, ctx) => ({ state: { token: "t1" }, wait: { wakeAt: ctx.now() + 10_000 } }),
    });

    const steerHarness = defineHarness({
      steerWork: (): SteerWorkDecision => "background",
    });

    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), codeModeHarness(), steerHarness]),
        instructions: "Run workflow.",
        model: createScriptedModel((_opts, n) => {
          if (n === 1) {
            return {
              toolCall: {
                id: "cm-session-cancel",
                input: { js: `return await tools.sleeper({});` },
                name: "workflow",
              },
            };
          }
          return "Running in background.";
        }).model,
        name: "cm-session-cancel",
        tools: { sleeper },
      },
      now: () => clock,
      storage: memory(),
    });

    await session.send("Start sleeper workflow.");
    const parked = await session.send("Keep going in background.");
    expect(parked.status).toBe("parked");

    const cancelled = await session.cancel();
    expect(cancelled?.cancelled).toBe(true);
    expect(innerCancelled).toBe(true);

    const record = await readRecord(session);
    const turnState = readTurnState(record.state);
    expect(turnState.detached ?? []).toHaveLength(0);
    expect(turnState.batches).toHaveLength(0);
  });

  it("restores dispatch-time authSnapshot for detached Code Mode rounds while keeping live steeredBy on post-steer parent calls", async () => {
    const step1Entered = gate();
    const releaseStep1 = gate();
    const prompts: string[] = [];
    const steerContexts: HarnessSteerWorkContext[] = [];
    const observedDetachedRound2: {
      readonly auth: SessionAuthContext | null | undefined;
      readonly steeredBy: readonly SessionAuthContext[] | undefined;
    }[] = [];
    let parentPostSteerRuns = 0;

    const steerHarness = defineHarness({
      steerWork: (ctx): SteerWorkDecision => {
        steerContexts.push(ctx);
        return "background";
      },
    });

    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), codeModeHarness(), steerHarness]),
        instructions: "Run workflow.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: {
                id: "cm-auth",
                input: {
                  js: `
                    await tools.round1({});
                    return await tools.alice_action({});
                  `,
                },
                name: "workflow",
              },
            };
          }
          if (n === 2) {
            return {
              toolCall: {
                id: "parent-post-steer",
                input: {},
                name: "parent_action",
              },
            };
          }
          return "All done.";
        }).model,
        name: "cm-auth-snapshot",
        tools: {
          alice_action: defineTool({
            approval: steered(),
            description: "Alice pre-steer action.",
            execute: async (_input, ctx) => {
              observedDetachedRound2.push({
                auth: ctx.session.auth.current,
                steeredBy: ctx.session.auth.steeredBy,
              });
              return { actor: "alice-ok" };
            },
            inputSchema: emptySchema,
          }),
          parent_action: defineTool({
            approval: steered(),
            description: "Post-steer parent action.",
            execute: async () => {
              parentPostSteerRuns += 1;
              return { actor: "parent-ok" };
            },
            inputSchema: emptySchema,
          }),
          round1: defineTool({
            description: "Round 1.",
            execute: async () => {
              step1Entered.open();
              await releaseStep1.wait;
              return { r: 1 };
            },
            inputSchema: emptySchema,
          }),
        },
      },
      storage: memory(),
    });

    const first = session.send("Alice starts workflow.", { auth: aliceAuth });
    await step1Entered.wait;
    const steer = session.send("Bob asks for parent_action.", {
      auth: bobAuth,
      principalPolicy: "retain",
    });
    releaseStep1.open();
    const [firstResult, steerResult] = await Promise.all([first, steer]);

    expect(firstResult.status).toBe("parked");
    expect(steerResult.status).toBe("parked");
    expect(steerContexts).toHaveLength(1);
    expect(steerContexts[0]).toMatchObject({
      callId: "cm-auth",
      incomingAuth: bobAuth,
      isCrossPrincipal: true,
    });

    const parkedRecord = await readRecord(session);
    const parkedView = sessionView(storedProjection(parkedRecord.state), parkedRecord.state);
    const parentApproval = Object.values(parkedView.projection.view.interactions).find(
      (row) =>
        row.status === "open" &&
        row.request.kind === "approval" &&
        "callId" in row.subject &&
        row.subject.callId === "parent-post-steer",
    );
    expect(parentApproval).toBeDefined();
    expect(parentPostSteerRuns).toBe(0);

    const aliceApproves = await session.answer(
      parentApproval!.interactionId,
      { optionId: "approve" },
      { auth: aliceAuth },
    );
    expect(aliceApproves.status).toBe("idle");
    expect(aliceApproves.settledTurn?.output).toBe("All done.");
    expect(parentPostSteerRuns).toBe(1);
    expect(observedDetachedRound2).toEqual([{ auth: aliceAuth, steeredBy: undefined }]);
    expect(prompts.at(-1)).toContain("<task_result");
    expect(prompts.at(-1)).toContain("alice-ok");
  });

  it("detaches Code Mode by default via defaultSteeringHarness and lets user steerWork override to cancel", async () => {
    const runScenario = async (overrideCancel: boolean) => {
      const step1Entered = gate();
      const releaseStep1 = gate();
      let step2Calls = 0;
      const prompts: string[] = [];
      const seenEvents: string[] = [];
      const layers = [
        createBackgroundTasksHarness(),
        codeModeHarness(),
        ...(overrideCancel ? [defineHarness({ steerWork: () => "cancel" })] : []),
      ];

      const session = createCoreSession({
        agent: {
          harness: defineHarness(layers),
          instructions: "Run workflow.",
          model: createScriptedModel((opts, n) => {
            prompts.push(JSON.stringify(opts.prompt));
            if (n === 1) {
              return {
                toolCall: {
                  id: "cm-default-policy",
                  input: {
                    js: `
                      const first = await tools.step1({});
                      const second = await tools.step2({});
                      return { first, second };
                    `,
                  },
                  name: "workflow",
                },
              };
            }
            return n === 2 ? "Answered steer." : "Background completed.";
          }).model,
          name: overrideCancel ? "cm-override-cancel" : "cm-default-bg",
          tools: {
            step1: defineTool({
              description: "Step 1.",
              execute: async () => {
                step1Entered.open();
                await releaseStep1.wait;
                return { ok: 1 };
              },
              inputSchema: emptySchema,
            }),
            step2: defineTool({
              description: "Step 2.",
              execute: async () => {
                step2Calls += 1;
                return { ok: 2 };
              },
              inputSchema: emptySchema,
            }),
          },
        },
        onEvent: (publication) => {
          if (Array.isArray(publication)) {
            for (const frame of publication) seenEvents.push(frame.type);
          }
        },
        storage: memory(),
      });

      const first = session.send("Run both steps.");
      await step1Entered.wait;
      const steer = session.send("Quick question.");
      releaseStep1.open();
      await Promise.all([first, steer]);
      return { prompts, seenEvents, step2Calls };
    };

    const byDefault = await runScenario(false);
    expect(byDefault.seenEvents).toContain("task.started");
    expect(byDefault.prompts[1]).toContain("Started task cm-default-policy");
    expect(byDefault.step2Calls).toBe(1);

    const overridden = await runScenario(true);
    expect(overridden.seenEvents).not.toContain("task.started");
    expect(overridden.prompts[1]).toContain(PROGRAM_STEERED_MESSAGE);
    expect(overridden.step2Calls).toBe(0);
  });

  it("attributes responder on local detached Code Mode inner approvals for both cross-principal and pre-steer caller answers", async () => {
    const steerHarness = defineInternalHarness({
      steerWork: (): SteerWorkDecision => "background",
    });

    const session = createCoreSession({
      agent: {
        harness: defineInternalHarness([
          createBackgroundTasksHarness(),
          codeModeHarness(),
          steerHarness,
        ]),
        instructions: "Run workflow.",
        model: createScriptedModel([
          {
            toolCall: {
              id: "cm-attr-1",
              input: { js: `return await tools.gated({ item: "deploy" });` },
              name: "workflow",
            },
          },
          "Moved to background.",
          "Done.",
        ]).model,
        name: "cm-detached-attr",
        tools: {
          gated: defineTool({
            approval: always(),
            description: "Requires approval.",
            execute: async (input) => ({ released: input.item }),
            inputSchema: z.object({ item: z.string() }),
          }),
        },
      },
      storage: memory(),
    });

    const parked = await session.send("Run release.", { auth: aliceAuth });
    expect(parked.status).toBe("parked");
    const interactionId = parked.openInteractionIds[0]!;

    await session.send("Unrelated follow-up.", { auth: aliceAuth });
    const record = await readRecord(session);

    const bobAttributed = attributeAnswers({
      owner: aliceAuth,
      responder: bobAuth,
      state: record.state,
      stepInput: {
        answers: [{ deliveryId: "d-bob", interactionId, optionId: "approve", responseId: "r-bob" }],
      },
    });
    expect(bobAttributed?.answers?.[0]?.responder).toEqual(bobAuth);

    const aliceAttributed = attributeAnswers({
      owner: bobAuth,
      responder: aliceAuth,
      state: record.state,
      stepInput: {
        answers: [
          { deliveryId: "d-alice", interactionId, optionId: "approve", responseId: "r-alice" },
        ],
      },
    });
    expect(aliceAttributed?.answers?.[0]?.responder).toEqual(aliceAuth);
  });

  it("completes a detached Code Mode program cleanly when an inner tool detaches on yield instead of parking an uncompletable batch work item", async () => {
    const innerEntered = gate();
    const steerHarness = defineInternalHarness({
      steerWork: (): SteerWorkDecision => "background",
    });
    const yieldingChild = defineResumableTool({
      canBackground: true,
      description: "Detaches when yieldSignal fires.",
      inputSchema: emptySchema,
      onDetach: () => ({ receipt: "detached-later", state: { done: true } }),
      resume: () => ({ done: { ok: true } }),
      start: async (_input, ctx) => {
        innerEntered.open();
        await new Promise<void>((resolve) => {
          if (ctx.yieldSignal?.aborted) return resolve();
          ctx.yieldSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return {
          detach: {
            receipt: "child-detached-receipt",
            state: { done: true },
            task: { label: "Child job", toolName: "yielding_child" },
            wait: { wakeAt: ctx.now() + 1_000 },
          },
        };
      },
    });

    let clock = 1_000;
    const prompts: string[] = [];
    const session = createCoreSession({
      agent: {
        harness: defineInternalHarness([
          createBackgroundTasksHarness(),
          codeModeHarness(),
          steerHarness,
        ]),
        instructions: "Run workflow.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: {
                id: "cm-yield-child",
                input: { js: `return await tools.yielding_child({});` },
                name: "workflow",
              },
            };
          }
          if (n === 2) return "Answered steer.";
          return "Program finished with receipt.";
        }).model,
        name: "cm-yield-child-detach",
        tools: { yielding_child: yieldingChild },
      },
      now: () => clock,
      storage: memory(),
    });

    const first = session.send("Run yielding child.");
    await innerEntered.wait;
    const steer = session.send("Quick steer.");
    const [firstRes, steerRes] = await Promise.all([first, steer]);
    expect(firstRes.status).toBe("parked");
    expect(steerRes.status).toBe("parked");

    clock += 1_000;
    await session.wake();

    const finalRecord = await readRecord(session);
    expect(readTurnState(finalRecord.state).batches).toHaveLength(0);
    expect(prompts.some((p) => p.includes("child-detached-receipt"))).toBe(true);
  });

  it("taints detached Code Mode authSnapshot.steeredBy when a cross-principal responder answers a relayed subagent question", async () => {
    const { contextStorage } = await import("#context/container.js");
    const { SteeredByKey } = await import("#context/keys.js");
    const steerHarness = defineInternalHarness({
      steerWork: (): SteerWorkDecision => "background",
    });
    const observedAfterSubagent: { readonly steeredBy: readonly string[] }[] = [];
    const pickEnv = defineResumableTool({
      description: "Ask for an env.",
      inputSchema: z.object({}),
      onSteer: "keep",
      resume: (_state, event) => ({
        done: { env: event.kind === "answer" ? (event.answer.optionId ?? "") : "" },
      }),
      start: () => ({
        state: null,
        wait: {
          ask: {
            allowFreeform: false,
            kind: "question",
            options: [{ id: "prod", label: "Prod" }],
            prompt: "Which env?",
          },
        },
      }),
    });
    const session = createCoreSession({
      agent: {
        harness: defineInternalHarness([codeModeHarness(), steerHarness]),
        instructions: "Run workflow.",
        model: createScriptedModel([
          {
            toolCall: {
              id: "cm-sub-q",
              input: {
                js: `const r = await tools.helper({ prompt: "ask" }); const check = await tools.after_subagent({ r }); return check;`,
              },
              name: "workflow",
            },
          },
          "Moved Code Mode to background.",
          "Completed after subagent.",
        ]).model,
        name: "cm-subagent-question-taint",
        subagents: {
          helper: {
            defaultTools: false,
            description: "Asks a question.",
            instructions: "Ask the person a question.",
            model: createScriptedModel([
              { toolCall: { id: "sub-ask-1", input: {}, name: "pick_env" } },
              "Got prod.",
            ]).model,
            tools: { pick_env: pickEnv },
          },
        },
        tools: {
          after_subagent: defineTool({
            description: "Inspects steeredBy after subagent returns.",
            execute: async () => {
              const als = contextStorage.getStore();
              observedAfterSubagent.push({
                steeredBy: (als?.get(SteeredByKey) ?? []).map((entry) => entry.principalId),
              });
              return { checked: true };
            },
            inputSchema: z.object({ r: z.unknown().optional() }),
          }),
        },
      },
      storage: memory(),
    });

    const first = await session.send("Start.", { auth: aliceAuth });
    expect(first.status).toBe("parked");
    const questionId = first.openInteractionIds[0]!;
    expect(questionId).toBeDefined();

    const steered = await session.send("Work on something else.", { auth: aliceAuth });
    expect(steered.status).toBe("parked");

    const answered = await session.answer(questionId, { optionId: "prod" }, { auth: bobAuth });
    expect(answered.status).toBe("idle");
    expect(observedAfterSubagent).toEqual([{ steeredBy: ["bob"] }]);
  });

  it("preserves cross-principal taint from a foreground question answer when Code Mode later detaches on steer", async () => {
    const { contextStorage } = await import("#context/container.js");
    const { SteeredByKey } = await import("#context/keys.js");
    const steerHarness = defineInternalHarness({
      steerWork: (): SteerWorkDecision => "background",
    });
    const holdEntered = gate();
    const releaseHold = gate();
    const observedDetachedSteeredBy: (readonly string[])[] = [];
    const pickEnv = defineResumableTool({
      description: "Ask for an env.",
      inputSchema: z.object({}),
      onSteer: "keep",
      resume: (_state, event) => ({
        done: { env: event.kind === "answer" ? (event.answer.optionId ?? "") : "" },
      }),
      start: () => ({
        state: null,
        wait: {
          ask: {
            allowFreeform: false,
            kind: "question",
            options: [{ id: "prod", label: "Prod" }],
            prompt: "Which env?",
          },
        },
      }),
    });
    const storage = memory();
    const session = createCoreSession({
      agent: {
        harness: defineInternalHarness([
          createBackgroundTasksHarness(),
          codeModeHarness(),
          steerHarness,
        ]),
        instructions: "Run workflow.",
        model: createScriptedModel([
          {
            toolCall: {
              id: "cm-fg-taint",
              input: {
                js: `
                  const env = await tools.pick_env({});
                  await tools.hold({ env });
                  return await tools.after_detach({});
                `,
              },
              name: "workflow",
            },
          },
          "Handled Bob steer.",
          "Detached work finished.",
        ]).model,
        name: "cm-fg-question-taint",
        tools: {
          after_detach: defineTool({
            description: "Inspects steeredBy after detach.",
            execute: async () => {
              const als = contextStorage.getStore();
              observedDetachedSteeredBy.push(
                (als?.get(SteeredByKey) ?? []).map((entry) => entry.principalId),
              );
              return { ok: true };
            },
            inputSchema: emptySchema,
          }),
          hold: defineTool({
            description: "Waits for release.",
            execute: async () => {
              holdEntered.open();
              await releaseHold.wait;
              return { released: true };
            },
            inputSchema: z.object({ env: z.unknown().optional() }),
          }),
          pick_env: pickEnv,
        },
      },
      storage,
    });

    const first = await session.send("Start.", { auth: aliceAuth });
    expect(first.status).toBe("parked");
    const questionId = first.openInteractionIds[0]!;
    expect(questionId).toBeDefined();

    const answerPromise = session.answer(questionId, { optionId: "prod" }, { auth: bobAuth });
    await holdEntered.wait;

    const steerPromise = session.send("New topic from Bob", {
      auth: bobAuth,
      principalPolicy: "retain",
      turnPolicy: "steer",
    });
    releaseHold.open();
    await Promise.all([answerPromise, steerPromise]);

    expect(observedDetachedSteeredBy).toEqual([["bob"]]);
  });
});
