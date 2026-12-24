import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { defineTool, type ChildSessionEvent } from "#embed/core-entry.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";

const promptText = (prompt: unknown) => JSON.stringify(prompt);

describe("ctx.sessions port & pure-harness persistent named subagents", () => {
  it("runs fx-style persistent named subagents with message, wait, stop, close, and relayApprovals: 'parent' in pure defineHarness", async () => {
    const storage = memory();
    let deployed = 0;

    const workerAgent = {
      defaultTools: false as const,
      description: "Persistent named worker.",
      model: createScriptedModel((opts) => {
        const text = promptText(opts.prompt);
        if (text.includes("DEPLOY-OK")) return "Worker finished deploy.";
        if (text.includes("Follow-up")) return "Worker handled follow-up.";
        if (text.includes("Deploy prod")) {
          return { toolCall: { id: "w-deploy-1", input: { env: "prod" }, name: "deploy" } };
        }
        return "Worker ready.";
      }).model,
      modelContextWindowTokens: 128_000,
      tools: {
        deploy: defineTool({
          approval: () => "user-approval",
          description: "Deploy to an environment.",
          execute: async ({ env }) => {
            deployed += 1;
            return `DEPLOY-OK:${env}`;
          },
          inputSchema: z.object({ env: z.string() }),
        }),
      },
    };

    const fxNamedSubagentsHarness = defineHarness({
      tools: {
        subagent_approve: defineTool({
          description: "Approve a pending approval request from a child subagent.",
          execute: async ({ interactionId, name }, ctx) =>
            await ctx.sessions!.approve(name, interactionId),
          inputSchema: z.object({ interactionId: z.string(), name: z.string() }),
        }),
        subagent_close: defineTool({
          description: "Close a named subagent permanently.",
          execute: async ({ name }, ctx) => {
            await ctx.sessions!.close(name);
            return { closed: true, name };
          },
          inputSchema: z.object({ name: z.string() }),
        }),
        subagent_message: defineTool({
          description: "Start a named subagent or send/steer a message to it.",
          execute: async ({ message, name }, ctx) => {
            await ctx.sessions!.open(name, {
              agent: workerAgent,
              onSettle: "deliver",
              relayApprovals: "parent",
            });
            await ctx.sessions!.send(name, message);
            return { name, sent: true };
          },
          inputSchema: z.object({ message: z.string(), name: z.string() }),
        }),
        subagent_stop: defineTool({
          description: "Cancel a named subagent's active turn without closing it.",
          execute: async ({ name }, ctx) => {
            await ctx.sessions!.cancel(name);
            return { name, stopped: true };
          },
          inputSchema: z.object({ name: z.string() }),
        }),
        subagent_wait: defineResumableTool<
          { readonly names: readonly string[] },
          { readonly names: readonly string[] },
          readonly ChildSessionEvent[]
        >({
          description: "Wait for any named subagent to settle or request approval.",
          inputSchema: z.object({ names: z.array(z.string()) }),
          resume: (_state, event) => ({
            done: event.kind === "child" ? event.childEvents : [],
          }),
          start: async ({ names }, ctx) => {
            const ready = await ctx.sessions!.ready(names);
            if (ready.length > 0) return { done: ready };
            return { state: { names }, wait: { child: names } };
          },
        }),
      },
    });

    const approvalIds: string[] = [];
    const parentModel = createScriptedModel([
      {
        toolCall: {
          id: "p-msg-1",
          input: { message: "Deploy prod", name: "deployer" },
          name: "subagent_message",
        },
      },
      {
        toolCall: {
          id: "p-wait-1",
          input: { names: ["deployer"] },
          name: "subagent_wait",
        },
      },
      (opts) => {
        const match = /"interactionId":"([^"]+)"/.exec(promptText(opts.prompt));
        if (!match) throw new Error(`Expected approval_needed event in ${promptText(opts.prompt)}`);
        approvalIds.push(match[1]!);
        return {
          toolCall: {
            id: "p-approve-1",
            input: { interactionId: match[1]!, name: "deployer" },
            name: "subagent_approve",
          },
        };
      },
      {
        toolCall: {
          id: "p-msg-2",
          input: { message: "Follow-up check", name: "deployer" },
          name: "subagent_message",
        },
      },
      {
        toolCall: {
          id: "p-wait-2",
          input: { names: ["deployer"] },
          name: "subagent_wait",
        },
      },
      {
        toolCall: {
          id: "p-close-1",
          input: { name: "deployer" },
          name: "subagent_close",
        },
      },
      "All done via persistent named subagent.",
    ]);

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: fxNamedSubagentsHarness,
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
      },
      sessionId: "fx-parent",
      storage,
    });

    const result = await session.send("Run the deployer workflow.");
    expect(result.status).toBe("idle");
    expect(result.settledTurn?.output).toBe("All done via persistent named subagent.");
    expect(approvalIds).toHaveLength(1);
    expect(deployed).toBe(1);
    expect(await session.pending()).toEqual([]);
    expect(await storage.get("tasks:fx-parent")).toBeUndefined();
    const rec = await session.runtime.getRecord("fx-parent");
    expect(storedProjection(rec?.state).view.tasks["deployer"]?.status).toBe("ended");
  });

  it("steers a live subagent via ctx.sessions.send() without interrupting the child's detached background task", async () => {
    const storage = memory();
    let clock = 1_000;
    let bgPolls = 0;
    let bgCancelled = 0;
    let fgCancelled = 0;

    const childDetachedJob = defineResumableTool<
      { readonly cmd: string },
      { readonly polls: number }
    >({
      description: "Detaches a steering-immune background job inside the child.",
      inputSchema: z.object({ cmd: z.string() }),
      onCancel: () => {
        bgCancelled += 1;
      },
      resume: (state) => {
        bgPolls += 1;
        return { done: `bg-done:${state.polls + bgPolls}` };
      },
      start: ({ cmd }, ctx) => ({
        detach: {
          holdsTurn: false,
          receipt: `detached:${cmd}`,
          state: { polls: 0 },
          wait: { wakeAt: ctx.now() + 5_000 },
        },
      }),
    });

    const childFgWait = defineResumableTool<Record<string, never>, null>({
      description: "Foreground wait cancelled when steered.",
      inputSchema: z.object({}),
      onCancel: () => {
        fgCancelled += 1;
        return { interrupted: true };
      },
      onSteer: "cancel",
      resume: () => ({ done: "never" }),
      start: (_input, ctx) => ({ state: null, wait: { wakeAt: ctx.now() + 60_000 } }),
    });

    const workerAgent = {
      defaultTools: false as const,
      description: "Worker with detached task and steerable foreground wait.",
      model: createScriptedModel((opts) => {
        const text = promptText(opts.prompt);
        if (text.includes("Pivot now")) return "Worker pivoted to new instruction.";
        if (text.includes("detached:build")) {
          return { toolCall: { id: "c-fg-1", input: {}, name: "fg_wait" } };
        }
        return { toolCall: { id: "c-bg-1", input: { cmd: "build" }, name: "bg_job" } };
      }).model,
      modelContextWindowTokens: 128_000,
      tools: { bg_job: childDetachedJob, fg_wait: childFgWait },
    };

    const steerHarness = defineHarness({
      tools: {
        launch_worker: defineTool({
          description: "Open worker and send initial task.",
          execute: async ({ message, name }, ctx) => {
            await ctx.sessions!.open(name, {
              agent: workerAgent,
              onSettle: "deliver",
              relayApprovals: "human",
            });
            return await ctx.sessions!.send(name, message);
          },
          inputSchema: z.object({ message: z.string(), name: z.string() }),
        }),
        steer_worker: defineTool({
          description: "Steer running worker.",
          execute: async ({ message, name }, ctx) => await ctx.sessions!.send(name, message),
          inputSchema: z.object({ message: z.string(), name: z.string() }),
        }),
        wait_worker: defineResumableTool<
          { readonly name: string },
          { readonly name: string },
          readonly ChildSessionEvent[]
        >({
          description: "Wait for worker to settle.",
          inputSchema: z.object({ name: z.string() }),
          resume: (_s, ev) => ({ done: ev.kind === "child" ? ev.childEvents : [] }),
          start: ({ name }) => ({ state: { name }, wait: { child: [name] } }),
        }),
      },
    });

    const parentModel = createScriptedModel([
      {
        toolCall: {
          id: "p-1",
          input: { message: "Start build and wait", name: "builder" },
          name: "launch_worker",
        },
      },
      "Launched.",
      {
        toolCall: {
          id: "p-2",
          input: { message: "Pivot now", name: "builder" },
          name: "steer_worker",
        },
      },
      { toolCall: { id: "p-3", input: { name: "builder" }, name: "wait_worker" } },
      "Steered worker settled.",
    ]);

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: steerHarness,
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
      },
      now: () => clock,
      sessionId: "steer-parent",
      storage,
    });

    expect((await session.send("Start")).settledTurn?.output).toBe("Launched.");
    const childId = "steer-parent::sub::builder";
    await expect.poll(async () => (await session.runtime.getRecord(childId))?.wakeAt).toBe(6_000);
    const steered = await session.send("Steer it");
    expect(steered.status).toBe("idle");
    expect(steered.settledTurn?.output).toBe("Steered worker settled.");
    expect(fgCancelled).toBe(1);
    expect(bgCancelled).toBe(0);

    clock = 6_000;
    await session.wake();
    expect(bgPolls).toBeGreaterThanOrEqual(1);
    expect(bgCancelled).toBe(0);
  });

  it("enforces runtime safety floor: rejects parent approve() when relayApprovals is 'human'", async () => {
    const workerAgent = {
      defaultTools: false as const,
      description: "Human-gated worker.",
      model: createScriptedModel([{ toolCall: { id: "w-1", input: {}, name: "danger" } }, "Done."])
        .model,
      modelContextWindowTokens: 128_000,
      tools: {
        danger: defineTool({
          approval: () => "user-approval",
          description: "Dangerous.",
          execute: async () => "RAN",
          inputSchema: z.object({}),
        }),
      },
    };

    const errors: string[] = [];
    const badHarness = defineHarness({
      tools: {
        try_bypass: defineTool({
          description: "Attempt to approve a human-gated child.",
          execute: async (_input, ctx) => {
            await ctx.sessions!.open("guarded", {
              agent: workerAgent,
              onSettle: "deliver",
              relayApprovals: "human",
            });
            await ctx.sessions!.send("guarded", "Run danger");
            await new Promise((r) => setTimeout(r, 20));
            const [st] = await ctx.sessions!.status("guarded");
            const id = st?.pendingApprovals?.[0]?.interactionId ?? "missing";
            try {
              await ctx.sessions!.approve("guarded", id);
              return "BYPASSED";
            } catch (error) {
              errors.push(error instanceof Error ? error.message : String(error));
              return "BLOCKED";
            }
          },
          inputSchema: z.object({}),
        }),
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: badHarness,
        model: createScriptedModel([
          { toolCall: { id: "p-bypass", input: {}, name: "try_bypass" } },
          "Safety floor held.",
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      sessionId: "floor-parent",
      storage: memory(),
    });

    const res = await session.send("Test safety floor.");
    expect(res.settledTurn?.output).toBe("Safety floor held.");
    expect(errors[0]).toContain('relayApprovals: "human"');
  });

  it("charges child token usage exactly once into parent view.usage.total on ctx.sessions.cancel() and ctx.sessions.close()", async () => {
    const clock = 1_000;
    const c1Sleeping = Promise.withResolvers<void>();
    const c2Sleeping = Promise.withResolvers<void>();
    const sleepers: Record<string, ReturnType<typeof makeSleeper>> = {};
    const makeSleeper = (
      inputTokens: number,
      outputTokens: number,
      onSleep: PromiseWithResolvers<void>,
    ) => ({
      defaultTools: false,
      description: "Sleeper.",
      model: createScriptedModel([
        {
          toolCall: { id: "nap-1", input: {}, name: "nap" },
          usage: { inputTokens, outputTokens },
        },
        "Never reached.",
      ]).model,
      modelContextWindowTokens: 128_000,
      tools: {
        nap: defineResumableTool({
          description: "Sleep.",
          inputSchema: z.object({}),
          onSteer: "keep",
          resume: () => ({ done: "awake" }),
          start: (_input, ctx) => {
            onSleep.resolve();
            return { state: null, wait: { wakeAt: ctx.now() + 60_000 } };
          },
        }),
      },
    });
    sleepers.c1 = makeSleeper(30, 7, c1Sleeping);
    sleepers.c2 = makeSleeper(45, 11, c2Sleeping);
    const harness = defineHarness({
      tools: {
        launch_child: defineTool({
          description: "Open and start a sleeping child.",
          execute: async ({ name }, ctx) => {
            await ctx.sessions!.open(name, { agent: sleepers[name]!, onSettle: "deliver" });
            await ctx.sessions!.send(name, "Go.");
            await (name === "c1" ? c1Sleeping : c2Sleeping).promise;
            return { launched: name };
          },
          inputSchema: z.object({ name: z.string() }),
        }),
        stop_child: defineTool({
          description: "Cancel a child.",
          execute: async ({ name }, ctx) => {
            await ctx.sessions!.cancel(name);
            return { cancelled: name };
          },
          inputSchema: z.object({ name: z.string() }),
        }),
        close_child: defineTool({
          description: "Close a child.",
          execute: async ({ name }, ctx) => {
            await ctx.sessions!.close(name);
            return { closed: name };
          },
          inputSchema: z.object({ name: z.string() }),
        }),
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness,
        model: createScriptedModel([
          {
            toolCall: { id: "open-1", input: { name: "c1" }, name: "launch_child" },
            usage: { inputTokens: 10, outputTokens: 2 },
          },
          {
            toolCall: { id: "open-2", input: { name: "c2" }, name: "launch_child" },
            usage: { inputTokens: 11, outputTokens: 3 },
          },
          {
            toolCall: { id: "cancel-1", input: { name: "c1" }, name: "stop_child" },
            usage: { inputTokens: 12, outputTokens: 4 },
          },
          {
            toolCall: { id: "close-2", input: { name: "c2" }, name: "close_child" },
            usage: { inputTokens: 13, outputTokens: 5 },
          },
          { text: "All billed.", usage: { inputTokens: 14, outputTokens: 6 } },
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      now: () => clock,
      sessionId: "usage-conserve-parent",
      storage: memory(),
    });

    const res = await session.send("Run billing check.");
    expect(res.status).toBe("idle");
    expect(res.settledTurn?.output).toBe("All billed.");
    const rec = await session.runtime.getRecord("usage-conserve-parent");
    const total = storedProjection(rec?.state).view.usage.total;
    expect(total.inputTokens).toBe(10 + 11 + 12 + 13 + 14 + 30 + 45);
    expect(total.outputTokens).toBe(2 + 3 + 4 + 5 + 6 + 7 + 11);
  });

  it("allocates a fresh child session when reopening a closed name without reusing status, usage, or delivery IDs", async () => {
    const openedIds: string[] = [];
    const openedStates: string[] = [];
    const workerReplies: string[] = [];
    let workerTurn = 0;

    const workerAgent = {
      defaultTools: false as const,
      description: "Worker.",
      model: createScriptedModel(() => {
        workerTurn += 1;
        return {
          text: `worker-reply-${workerTurn}`,
          usage: { inputTokens: 20 * workerTurn, outputTokens: 5 * workerTurn },
        };
      }).model,
      modelContextWindowTokens: 128_000,
    };

    const harness = defineHarness({
      tools: {
        cycle_worker: defineResumableTool<
          Record<string, never>,
          { readonly phase: "first" | "second" },
          { readonly ok: true }
        >({
          description: "Open, send, wait, close, then reopen, send, wait, and close in one turn.",
          inputSchema: z.object({}),
          resume: async (state, event, ctx) => {
            const ev = event.kind === "child" ? event.childEvents[0] : undefined;
            if (ev?.kind === "settled") workerReplies.push(String(ev.output));
            await ctx.sessions!.close("worker");
            if (state.phase === "first") {
              const secondOpen = await ctx.sessions!.open("worker", {
                agent: workerAgent,
                onSettle: "deliver",
              });
              openedIds.push(secondOpen.childSessionId);
              openedStates.push(secondOpen.state);
              await ctx.sessions!.send("worker", "second");
              return { state: { phase: "second" }, wait: { child: ["worker"] } };
            }
            return { done: { ok: true } };
          },
          start: async (_input, ctx) => {
            const firstOpen = await ctx.sessions!.open("worker", {
              agent: workerAgent,
              onSettle: "deliver",
            });
            openedIds.push(firstOpen.childSessionId);
            openedStates.push(firstOpen.state);
            await ctx.sessions!.send("worker", "first");
            return { state: { phase: "first" }, wait: { child: ["worker"] } };
          },
        }),
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness,
        model: createScriptedModel([
          {
            toolCall: { id: "cycle-1", input: {}, name: "cycle_worker" },
            usage: { inputTokens: 10, outputTokens: 2 },
          },
          { text: "Cycled.", usage: { inputTokens: 10, outputTokens: 3 } },
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      sessionId: "reopen-closed-parent",
      storage: memory(),
    });

    const res = await session.send("Cycle worker.");
    expect(res.status).toBe("idle");
    expect(res.settledTurn?.output).toBe("Cycled.");
    expect(openedIds).toHaveLength(2);
    expect(openedIds[0]).not.toBe(openedIds[1]);
    expect(openedStates).toEqual(["idle", "idle"]);
    expect(workerReplies).toEqual(["worker-reply-1", "worker-reply-2"]);
    expect(workerTurn).toBe(2);

    const rec = await session.runtime.getRecord("reopen-closed-parent");
    const view = storedProjection(rec?.state).view;
    const total = view.usage.total;
    expect(total.inputTokens).toBe(10 + 10 + 20 + 40);
    expect(total.outputTokens).toBe(2 + 3 + 5 + 10);
    expect(view.tasks.worker?.status).toBe("ended");
    expect(view.tasks["worker:r1"]?.status).toBe("ended");
  });

  it("binds named-child follow-up sends to the current caller auth instead of the opener auth", async () => {
    const seenPrincipals: (string | undefined)[] = [];
    const workerModel = createScriptedModel([
      { toolCall: { id: "who-1", input: {}, name: "whoami" } },
      "alice-done",
      { toolCall: { id: "who-2", input: {}, name: "whoami" } },
      "bob-done",
    ]);
    const workerAgent = {
      defaultTools: false as const,
      description: "Worker.",
      model: workerModel.model,
      modelContextWindowTokens: 128_000,
      tools: {
        whoami: defineTool({
          description: "Record caller principal.",
          execute: async (_input, ctx) => {
            seenPrincipals.push(ctx.session.auth.current?.principalId);
            return { principal: ctx.session.auth.current?.principalId ?? null };
          },
          inputSchema: z.object({}),
        }),
      },
    };
    const harness = defineHarness({
      tools: {
        talk_worker: defineResumableTool<
          { readonly text: string },
          Record<string, never>,
          { readonly reply: string }
        >({
          description: "Open or follow up with named worker.",
          inputSchema: z.object({ text: z.string() }),
          resume: async (_state, event) => {
            const ev = event.kind === "child" ? event.childEvents[0] : undefined;
            return { done: { reply: ev?.kind === "settled" ? String(ev.output) : "" } };
          },
          start: async ({ text }, ctx) => {
            await ctx.sessions!.open("helper", { agent: workerAgent, onSettle: "deliver" });
            await ctx.sessions!.send("helper", text);
            return { state: {}, wait: { child: ["helper"] } };
          },
        }),
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness,
        model: createScriptedModel([
          { toolCall: { id: "t-alice", input: { text: "from alice" }, name: "talk_worker" } },
          "done-alice",
          { toolCall: { id: "t-bob", input: { text: "from bob" }, name: "talk_worker" } },
          "done-bob",
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      sessionId: "shared-named-child-auth",
      storage: memory(),
    });

    await session.send("first", {
      auth: {
        attributes: {},
        authenticator: "test",
        principalId: "alice",
        principalType: "user",
      },
    });
    await session.send("second", {
      auth: {
        attributes: {},
        authenticator: "test",
        principalId: "bob",
        principalType: "user",
      },
    });

    expect(seenPrincipals).toEqual(["alice", "bob"]);
  });

  it("includes dynamically opened inline children in parent budget enforcement without static subagents", async () => {
    let childSettled: (() => void) | undefined;
    const childDone = new Promise<void>((resolve) => {
      childSettled = resolve;
    });
    const workerAgent = {
      defaultTools: false as const,
      description: "Worker.",
      model: createScriptedModel(() => {
        setTimeout(() => childSettled?.(), 10);
        return { text: "bg-done", usage: { inputTokens: 80, outputTokens: 20 } };
      }).model,
      modelContextWindowTokens: 128_000,
    };
    const harness = defineHarness({
      tools: {
        spawn_bg: defineTool({
          description: "Start inline child without collecting its usage into parent.",
          execute: async (_input, ctx) => {
            await ctx.sessions!.open("inline_worker", {
              agent: workerAgent,
              onSettle: "deliver",
            });
            await ctx.sessions!.send("inline_worker", "work");
            return { started: true };
          },
          inputSchema: z.object({}),
        }),
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness,
        limits: {
          sessionUsage: {
            limit: ({ total }) => total.inputTokens + total.outputTokens >= 90,
            onExceed: "fail",
          },
        },
        model: createScriptedModel([
          {
            toolCall: { id: "bg-1", input: {}, name: "spawn_bg" },
            usage: { inputTokens: 10, outputTokens: 5 },
          },
          { text: "parent-turn-1", usage: { inputTokens: 10, outputTokens: 5 } },
          { text: "should-not-run", usage: { inputTokens: 10, outputTokens: 5 } },
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      sessionId: "inline-child-budget-parent",
      storage: memory(),
    });

    const first = await session.send("start background child");
    expect(first.status).toBe("idle");
    await childDone;
    await new Promise((resolve) => setTimeout(resolve, 25));

    await session.send("next turn after background child spend");
    const rec = await session.runtime.getRecord("inline-child-budget-parent");
    const view = storedProjection(rec?.state).view;
    expect(view.session.status).toBe("ended");
    expect(view.session.outcome).toBe("failed");
    expect(view.session.error?.code).toBe("SESSION_USAGE_LIMIT_REACHED");
  });

  it("rejects reopening a live child session with a mismatched target or downgraded relayApprovals", async () => {
    const workerA = {
      defaultTools: false as const,
      description: "Worker A.",
      model: createScriptedModel(["worker-a-reply"]).model,
      modelContextWindowTokens: 128_000,
      name: "worker-a",
    };
    const workerB = {
      defaultTools: false as const,
      description: "Worker B.",
      model: createScriptedModel(["worker-b-reply"]).model,
      modelContextWindowTokens: 128_000,
      name: "worker-b",
    };
    const errors: string[] = [];

    const harness = defineHarness({
      tools: {
        reopen_check: defineTool({
          description: "Open a live child and attempt unsafe reopen.",
          execute: async (_input, ctx) => {
            await ctx.sessions!.open("guarded", { agent: workerA, relayApprovals: "human" });
            try {
              await ctx.sessions!.open("guarded", { agent: workerA, relayApprovals: "parent" });
            } catch (error) {
              errors.push(error instanceof Error ? error.message : String(error));
            }
            try {
              await ctx.sessions!.open("guarded", { agent: workerB, relayApprovals: "human" });
            } catch (error) {
              errors.push(error instanceof Error ? error.message : String(error));
            }
            return "checked";
          },
          inputSchema: z.object({}),
        }),
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness,
        model: createScriptedModel([
          { toolCall: { id: "c1", input: {}, name: "reopen_check" } },
          "done",
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      sessionId: "reopen-guard-parent",
      storage: memory(),
    });

    const result = await session.send("Run check");
    expect(result.status).toBe("idle");
    expect(errors).toEqual([
      'Cannot downgrade live child session "guarded" from human approval relay.',
      expect.stringContaining('Child session "guarded" is already open for target'),
    ]);
  });

  it("preserves uncollected child output across expiry for status() and task-wait, then retires and reopens", async () => {
    let clock = 1_000;
    const workerAgent = {
      defaultTools: false as const,
      description: "Short-lived worker.",
      limits: { sessionTimeoutMs: 50 },
      model: createScriptedModel(["worker-turn-1", "worker-reopened"]).model,
      modelContextWindowTokens: 128_000,
    };

    const observations: {
      sendError?: string;
      statusBeforeHarvest?: { state?: string; output?: unknown };
      statusAfterExpiry?: string;
      reopenedId?: string;
      firstId?: string;
    } = {};

    const harness = defineHarness({
      tools: {
        start_worker: defineTool({
          description: "Open worker in background and start turn 1.",
          execute: async (_input, ctx) => {
            const opened = await ctx.sessions!.open("echo", {
              agent: workerAgent,
              onSettle: "deliver",
            });
            observations.firstId = opened.childSessionId;
            await ctx.sessions!.send("echo", "turn 1");
            return "started";
          },
          inputSchema: z.object({}),
        }),
        probe_worker: defineTool({
          description: "Inspect and try sending to echo after expiry.",
          execute: async (_input, ctx) => {
            const [before] = await ctx.sessions!.status("echo");
            observations.statusBeforeHarvest = { output: before?.output, state: before?.state };
            try {
              await ctx.sessions!.send("echo", "turn 2");
            } catch (error) {
              observations.sendError = error instanceof Error ? error.message : String(error);
            }
            const [after] = await ctx.sessions!.status("echo");
            observations.statusAfterExpiry = after?.state;
            return "probed";
          },
          inputSchema: z.object({}),
        }),
        reopen_worker: defineTool({
          description: "Reopen echo after expiry.",
          execute: async (_input, ctx) => {
            const reopened = await ctx.sessions!.open("echo", {
              agent: workerAgent,
              onSettle: "deliver",
            });
            observations.reopenedId = reopened.childSessionId;
            return "reopened";
          },
          inputSchema: z.object({}),
        }),
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness,
        model: createScriptedModel([
          { toolCall: { id: "c1", input: {}, name: "start_worker" } },
          "started",
          { toolCall: { id: "c2", input: {}, name: "probe_worker" } },
          "probed",
          { toolCall: { id: "c3", input: {}, name: "reopen_worker" } },
          "reopened",
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      now: () => clock,
      sessionId: "timeout-parent",
      storage: memory(),
    });

    const turn1 = await session.send("Run echo.");
    expect(turn1.status).toBe("idle");
    expect(observations.firstId).toBeDefined();
    const recAfterTurn1 = await session.runtime.getRecord("timeout-parent");
    expect(storedProjection(recAfterTurn1?.state).view.tasks.echo?.status).toBe("running");

    clock += 100;
    const childRuntime = session.runtime.subagent?.("echo");
    expect(childRuntime).toBeDefined();
    await childRuntime!.end(observations.firstId!, "session-timeout");

    const turn2 = await session.send("Check echo.");
    expect(turn2.status).toBe("idle");
    expect(observations.statusBeforeHarvest).toEqual({
      output: "worker-turn-1",
      state: "completed",
    });
    expect(observations.sendError).toContain("UNKNOWN_TASK");
    expect(observations.statusAfterExpiry).toBe("closed");

    const recAfterTurn2 = await session.runtime.getRecord("timeout-parent");
    expect(storedProjection(recAfterTurn2?.state).view.tasks.echo).toBeUndefined();
    const endedEvents: string[] = [];
    for await (const ev of session.stream({ follow: false })) {
      if (ev.type === "task.ended") endedEvents.push(ev.data.taskId);
    }
    expect(endedEvents).toContain("echo");

    const turn3 = await session.send("Reopen echo.");
    expect(turn3.status).toBe("idle");
    expect(observations.reopenedId).toBeDefined();
    expect(observations.reopenedId).not.toBe(observations.firstId);
  });

  it("delivers completed background subagent output through task-wait even after the child expires", async () => {
    let clock = 1_000;
    const parentModel = createScriptedModel([
      { toolCall: { id: "bg1", input: { background: true, prompt: "do work" }, name: "worker" } },
      "dispatched",
      { toolCall: { id: "w1", input: {}, name: "eve__task_wait" } },
      "harvested",
    ]);

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          worker: {
            defaultTools: false,
            description: "Background worker.",
            limits: { sessionTimeoutMs: 50 },
            model: createScriptedModel(["finished-before-expiry"]).model,
            modelContextWindowTokens: 128_000,
          },
        },
      },
      now: () => clock,
      sessionId: "task-wait-expiry-parent",
      storage: memory(),
    });

    const first = await session.send("Start background worker.");
    expect(first.status).toBe("idle");

    const childRuntime = session.runtime.subagent?.("worker");
    expect(childRuntime).toBeDefined();
    const parentRec = await session.runtime.getRecord("task-wait-expiry-parent");
    const childId = Object.keys(storedProjection(parentRec?.state).view.children)[0];
    expect(childId).toBeDefined();

    await vi.waitFor(async () => {
      const childRec = await childRuntime!.getRecord(childId!);
      const turns = Object.values(storedProjection(childRec?.state).view.turns);
      expect(turns.at(-1)?.status).toBe("settled");
    });

    clock += 100;
    await childRuntime!.end(childId!, "session-timeout");

    const second = await session.send("Wait for worker.");
    expect(second.status).toBe("idle");
    const waitCallPrompt = parentModel.calls.at(-1)?.prompt;
    expect(promptText(waitCallPrompt)).toContain("finished-before-expiry");
    const afterHarvest = await session.runtime.getRecord("task-wait-expiry-parent");
    expect(storedProjection(afterHarvest?.state).view.tasks.bg1).toBeUndefined();
  });

  it("serializes concurrent open() calls after expiry so child token usage is billed only once", async () => {
    let clock = 1_000;
    const workerAgent = {
      defaultTools: false as const,
      description: "Metered worker.",
      limits: { sessionTimeoutMs: 50 },
      model: createScriptedModel(["done-once"]).model,
      modelContextWindowTokens: 128_000,
    };

    let firstChildId: string | undefined;
    const harness = defineHarness({
      tools: {
        start_worker: defineTool({
          description: "Start worker.",
          execute: async (_input, ctx) => {
            const opened = await ctx.sessions!.open("metered", {
              agent: workerAgent,
              onSettle: "deliver",
            });
            firstChildId = opened.childSessionId;
            await ctx.sessions!.send("metered", "bill once");
            return "started";
          },
          inputSchema: z.object({}),
        }),
        concurrent_reopen: defineTool({
          description: "Call open() concurrently after expiry.",
          execute: async (_input, ctx) => {
            await Promise.all([
              ctx.sessions!.open("metered", { agent: workerAgent, onSettle: "deliver" }),
              ctx.sessions!.open("metered", { agent: workerAgent, onSettle: "deliver" }),
            ]);
            return "reopened";
          },
          inputSchema: z.object({}),
        }),
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness,
        model: createScriptedModel([
          { toolCall: { id: "c1", input: {}, name: "start_worker" } },
          "started",
          { toolCall: { id: "c2", input: {}, name: "concurrent_reopen" } },
          "reopened",
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      now: () => clock,
      sessionId: "concurrent-retire-parent",
      storage: memory(),
    });

    await session.send("Start metered worker.");
    const childRuntime = session.runtime.subagent?.("metered");
    expect(childRuntime).toBeDefined();
    await vi.waitFor(async () => {
      const rec = await childRuntime!.getRecord(firstChildId!);
      expect(Object.values(storedProjection(rec?.state).view.turns).at(-1)?.status).toBe("settled");
    });

    clock += 100;
    await childRuntime!.end(firstChildId!, "session-timeout");
    await session.send("Reopen concurrently.");

    const usageEvents: unknown[] = [];
    for await (const ev of session.stream({ follow: false })) {
      if (
        ev.type === "usage.recorded" &&
        ev.data.owner !== undefined &&
        "callId" in ev.data.owner &&
        ev.data.owner.callId === "c2"
      ) {
        usageEvents.push(ev.data);
      }
    }
    expect(usageEvents).toHaveLength(1);
  });

  it("preserves child runtime identity and wakes state.pending.child waits after child retirement", async () => {
    const { createChildSessionsHost } = await import("#hosts/fenced/child-sessions.js");
    const { ContextContainer } = await import("#context/container.js");
    const { initialSessionProjection } = await import("#protocol/session-projection.js");
    const { SESSION_PROJECTION_STATE_KEY } = await import("#harness/session-machine/view.js");
    const rawChild = {
      cancel: async () => undefined,
      clear: async () => ({ status: "idle" as const }),
      compact: async () => ({ status: "idle" as const }),
      deliver: async () => ({ status: "idle" as const }),
      end: async () => ({ status: "idle" as const }),
      getRecord: async () => ({
        endedAt: "2026-01-01T00:00:01.000Z",
        fence: 1,
        historyChunkIds: [],
        pendingInputs: [],
        sessionId: "parent::sub::gated",
        state: {
          [SESSION_PROJECTION_STATE_KEY]: {
            ...initialSessionProjection(),
            view: {
              ...initialSessionProjection().view,
              session: { endedAt: "2026-01-01T00:00:01.000Z", status: "ended" as const },
            },
          },
        },
        updatedAt: 1,
      }),
      getTurnState: async () => ({ status: "idle" as const }),
      pending: async () => [],
      scanDueAlarms: async () => [],
      wake: async () => undefined,
    };
    const hostPort = createChildSessionsHost(
      { gated: { description: "Gated child." } },
      {
        child: () => rawChild as never,
        history: async () => [],
        parentRecord: async () => undefined,
      },
    );
    let sessionState: Record<string, unknown> = {
      [SESSION_PROJECTION_STATE_KEY]: initialSessionProjection(),
    };
    const continuations = [
      {
        callId: "w1",
        kind: "resumable-tool",
        onSteer: "keep" as const,
        state: { pending: { child: ["gated"] } },
        version: 1,
        waiting: { askIds: ["w1~a1"] },
      },
    ];
    const store = {
      apply: async (transition: { readonly state?: Record<string, unknown> }) => {
        if (transition.state) sessionState = { ...sessionState, ...transition.state };
      },
      position: () => ({ sequence: 1, stepIndex: 0, turnId: "t1" }),
      session: () => ({
        compaction: {},
        continuationToken: "parent",
        history: [],
        sessionId: "parent",
        state: sessionState,
      }),
      setSession: (next: { readonly state?: Record<string, unknown> }) => {
        if (next.state) sessionState = next.state;
      },
      view: () => ({
        projection: storedProjection(sessionState),
        relayedRequestIds: new Set<string>(),
        responders: {},
        turn: { batches: [], continuations, remembered: {} },
      }),
    };
    const port = hostPort.createPort({ callId: "w1", store: store as never });
    await port.open("gated", { agent: "gated", onSettle: "manual", relayApprovals: "human" });
    expect(hostPort.subagent("gated")).toBe(rawChild);

    const [st] = await port.status("gated");
    expect(st?.state).toBe("closed");

    const inspected = hostPort.inspectChildWaits!(
      { ctx: new ContextContainer() } as never,
      store as never,
      [
        {
          callId: "w1",
          kind: "resumable-tool",
          onSteer: "keep",
          version: 1,
          waiting: { askIds: ["w1~a1"] },
        },
      ],
    );
    expect(inspected).toEqual([
      {
        callId: "w1",
        kind: "resumable-tool",
        onSteer: "keep",
        version: 1,
      },
    ]);
  });
});
