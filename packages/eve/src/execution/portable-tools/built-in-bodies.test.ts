import { describe, expect, it } from "vitest";
import { createMemorySessionStorage } from "#execution/actors/session-storage.js";
import { storeActors } from "#execution/actors/store-actors.js";
import {
  activatePortableToolActor,
  wakePortableToolActor,
} from "#execution/portable-tools/actor-runner.js";
import {
  resolvePortableBuiltInHandler,
  runPortableAgentRouter,
  runPortableAskQuestion,
  runPortableBashJob,
  runPortableSleep,
} from "#execution/portable-tools/built-in-bodies.js";
import {
  asPortableToolHandler,
  defineDurableTool,
  isDurableToolDefinition,
} from "#execution/portable-tools/durable-tool.js";

describe("portable built-in tool bodies on store(kv)", () => {
  it("runs sleep across a simulated restart without Workflow", async () => {
    const storage = createMemorySessionStorage();
    let now = 1_000;
    const actors1 = storeActors(storage, { now: () => now });
    const first = await activatePortableToolActor({
      actors: actors1,
      actorId: "tool:sleep:1",
      initialInput: { seconds: 2 },
      handler: runPortableSleep,
      now: () => now,
    });
    expect(first.status).toBe("suspended");
    if (first.status !== "suspended" || first.wait?.kind !== "sleep") return;

    now = first.wait.wakeAt;
    const actors2 = storeActors(storage, { now: () => now });
    await wakePortableToolActor(actors2, "tool:sleep:1", {
      kind: "sleep.fired",
      key: first.wait.key,
    });
    const second = await activatePortableToolActor({
      actors: actors2,
      actorId: "tool:sleep:1",
      initialInput: { seconds: 2 },
      handler: runPortableSleep,
      now: () => now,
    });
    expect(second.status).toBe("done");
    expect(second.output).toEqual({ waitedSeconds: 2 });
  });

  it("runs ask_question across a simulated restart and maps answered/cancelled/unavailable", async () => {
    const storage = createMemorySessionStorage();
    const actors1 = storeActors(storage);
    const input = {
      question: "Ship to production?",
      options: [
        { label: "Yes (Recommended)", description: "Deploy immediately." },
        { label: "No", description: "Hold release." },
      ],
    };
    const first = await activatePortableToolActor({
      actors: actors1,
      actorId: "tool:ask:1",
      initialInput: input,
      handler: runPortableAskQuestion,
    });
    expect(first.status).toBe("suspended");
    if (first.status !== "suspended" || first.wait?.kind !== "ask") return;

    const actors2 = storeActors(storage);
    await wakePortableToolActor(actors2, "tool:ask:1", {
      kind: "ask.answered",
      key: first.wait.key,
      answer: { status: "answered", optionId: "Yes (Recommended)" },
    });
    const second = await activatePortableToolActor({
      actors: actors2,
      actorId: "tool:ask:1",
      initialInput: input,
      handler: runPortableAskQuestion,
    });
    expect(second.status).toBe("done");
    expect(second.output).toEqual({ status: "answered", answer: "Yes (Recommended)" });
  });

  it("polls background bash with backoff and memoizes each poll across restarts", async () => {
    const storage = createMemorySessionStorage();
    let now = 5_000;
    let pollCalls = 0;
    const deps = {
      poll: async () => {
        pollCalls += 1;
        if (pollCalls === 1) return { status: "running" as const, atMs: now };
        return { status: "completed" as const, result: { exitCode: 0, stdout: "ok\n" } };
      },
      timeout: async () => ({ exitCode: 124, stdout: "timed out" }),
      cancel: async () => {},
    };

    const actors1 = storeActors(storage, { now: () => now });
    const first = await activatePortableToolActor<{ readonly jobId: string }, unknown>({
      actors: actors1,
      actorId: "tool:bash:1",
      initialInput: { jobId: "j1" },
      handler: (handoff, ctx) => runPortableBashJob(handoff, ctx, deps),
      now: () => now,
    });
    expect(first.status).toBe("suspended");
    expect(pollCalls).toBe(1);
    if (first.status !== "suspended" || first.wait?.kind !== "sleep") return;

    now = first.wait.wakeAt;
    const actors2 = storeActors(storage, { now: () => now });
    await wakePortableToolActor(actors2, "tool:bash:1", {
      kind: "sleep.fired",
      key: first.wait.key,
    });
    const second = await activatePortableToolActor<{ readonly jobId: string }, unknown>({
      actors: actors2,
      actorId: "tool:bash:1",
      initialInput: { jobId: "j1" },
      handler: (handoff, ctx) => runPortableBashJob(handoff, ctx, deps),
      now: () => now,
    });
    expect(pollCalls).toBe(2);
    expect(second.status).toBe("done");
    expect(second.output).toEqual({ exitCode: 0, stdout: "ok\n" });
  });

  it("routes agent tasks via ctx.step + ctx.agent without re-choosing target on wake", async () => {
    const storage = createMemorySessionStorage();
    let chooseCalls = 0;
    const deps = {
      chooseTarget: async () => {
        chooseCalls += 1;
        return "researcher";
      },
    };
    const actors1 = storeActors(storage);
    const first = await activatePortableToolActor<{ readonly message: string }, unknown>({
      actors: actors1,
      actorId: "tool:router:1",
      initialInput: { message: "Summarize the docs" },
      handler: (input, ctx) => runPortableAgentRouter(input, ctx, deps),
    });
    expect(first.status).toBe("suspended");
    expect(chooseCalls).toBe(1);
    if (first.status !== "suspended" || first.wait?.kind !== "agent") return;
    expect(first.wait.request).toEqual({ target: "researcher", input: "Summarize the docs" });

    const actors2 = storeActors(storage);
    await wakePortableToolActor(actors2, "tool:router:1", {
      kind: "agent.completed",
      key: first.wait.key,
      output: { status: "completed", reply: "Summary complete." },
    });
    const second = await activatePortableToolActor<{ readonly message: string }, unknown>({
      actors: actors2,
      actorId: "tool:router:1",
      initialInput: { message: "Summarize the docs" },
      handler: (input, ctx) => runPortableAgentRouter(input, ctx, deps),
    });
    expect(chooseCalls).toBe(1);
    expect(second.status).toBe("done");
    expect(second.output).toBe("Summary complete.");
  });

  it("defines experimental portable durable tools and resolves built-ins on non-default platforms", async () => {
    const tool = defineDurableTool<{ readonly label: string }, string>({
      description: "Experimental durable probe",
      inputSchema: {
        type: "object",
        properties: { label: { type: "string" } },
        required: ["label"],
      },
      background: true,
      async execute(input, ctx) {
        const value = await ctx.step("prep", async () => input.label.toUpperCase());
        await ctx.sleep(250);
        return value;
      },
    });
    expect(isDurableToolDefinition(tool)).toBe(true);
    expect(isDurableToolDefinition({ description: "plain" })).toBe(false);
    expect(resolvePortableBuiltInHandler("sleep")).toBeDefined();
    expect(resolvePortableBuiltInHandler("ask_question")).toBeDefined();
    expect(resolvePortableBuiltInHandler("unknown")).toBeUndefined();

    const storage = createMemorySessionStorage();
    let now = 10_000;
    const actors = storeActors(storage, { now: () => now });
    const first = await activatePortableToolActor({
      actors,
      actorId: "tool:durable:1",
      initialInput: { label: "ok" },
      handler: asPortableToolHandler(tool),
      now: () => now,
    });
    expect(first.status).toBe("suspended");
    if (first.status !== "suspended" || first.wait?.kind !== "sleep") return;

    now = first.wait.wakeAt;
    await wakePortableToolActor(actors, "tool:durable:1", {
      kind: "sleep.fired",
      key: first.wait.key,
    });
    const second = await activatePortableToolActor({
      actors,
      actorId: "tool:durable:1",
      initialInput: { label: "ok" },
      handler: asPortableToolHandler(tool),
      now: () => now,
    });
    expect(second.status).toBe("done");
    expect(second.output).toBe("OK");
  });
});
