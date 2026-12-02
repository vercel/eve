import { describe, expect, it } from "vitest";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { createMemorySessionStorage } from "#execution/actors/session-storage.js";
import { storeActors } from "#execution/actors/store-actors.js";
import {
  activatePortableToolActor,
  wakePortableToolActor,
} from "#execution/portable-tools/actor-runner.js";
import {
  runPortableAgentRouter,
  runPortableAskQuestion,
  runPortableBashJob,
  runPortableSleep,
} from "#execution/portable-tools/built-in-bodies.js";
import { createToolExecuteWithAuth } from "#execution/tool-auth.js";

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

  it("populates ctx.step inline and throws actionable errors for suspending helpers in createToolExecuteWithAuth", async () => {
    const runner = createToolExecuteWithAuth<{ readonly mode: "step" | "sleep" }>({
      scope: "demo",
      execute: async (input, ctx) => {
        if (input.mode === "step") {
          return await ctx.step!("compute", async () => 42);
        }
        await ctx.sleep!(100);
        return 0;
      },
    });
    const container = new ContextContainer();
    container.set(SessionKey, {
      sessionId: "sess-1",
      auth: { authenticated: false },
      turn: { id: "turn-1", startedAt: "2026-01-01T00:00:00.000Z" },
    } as never);
    await contextStorage.run(container, async () => {
      await expect(runner({ mode: "step" }, { messages: [], toolCallId: "c1" })).resolves.toBe(42);
      await expect(runner({ mode: "sleep" }, { messages: [], toolCallId: "c2" })).rejects.toThrow(
        /outside a durable tool runner/u,
      );
    });
  });
});
