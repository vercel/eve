import { describe, expect, it } from "vitest";

import { createMemorySessionStorage } from "#execution/actors/session-storage.js";
import { storeActors } from "#execution/actors/store-actors.js";
import {
  activatePortableToolActor,
  cancelPortableToolActor,
  wakePortableToolActor,
} from "#execution/portable-tools/actor-runner.js";
import {
  runPortableToolOnWorkflow,
  type PortableToolWorkflowDriver,
} from "#execution/portable-tools/workflow-bridge.js";
import type { PortableToolHandler } from "#execution/portable-tools/types.js";

describe("portable tool runner", () => {
  it("memoizes ctx.step across suspend/wake, handles Promise.all, sleep, hook, ask, and agent on Actors", async () => {
    const actors = storeActors(createMemorySessionStorage());
    let chargeCalls = 0;
    let parallelCalls = 0;

    const handler: PortableToolHandler<{ amount: number }, string> = async (input, ctx) => {
      const receipt = await ctx.step("charge", () => {
        chargeCalls += 1;
        return `rcpt-${input.amount}`;
      });
      const [a, b] = await Promise.all([
        ctx.step("fetch", () => {
          parallelCalls += 1;
          return "A";
        }),
        ctx.step("fetch", () => {
          parallelCalls += 1;
          return "B";
        }),
      ]);
      await ctx.sleep(500);
      const approval = await ctx.ask<string>({ question: "Ship it?" });
      const webhook = await ctx.hook<{ ok: boolean }>("wh-1");
      const summary = await ctx.agent<string>({ prompt: "Summarize" });
      return `${receipt}:${a}${b}:${approval}:${webhook.ok}:${summary}`;
    };

    let s = await activatePortableToolActor({
      actors,
      actorId: "tool-1",
      handler,
      initialInput: { amount: 42 },
      now: () => 1_000,
    });
    expect(s.status).toBe("suspended");
    expect(s.wait).toEqual({ kind: "sleep", key: "i0:sleep:500#1", wakeAt: 1_500 });
    expect(chargeCalls).toBe(1);
    expect(parallelCalls).toBe(2);
    expect(await actors.dueAlarms(1_500)).toEqual([
      { actorId: "tool-1", alarm: { at: 1_500, token: "i0:sleep:500#1" } },
    ]);

    await wakePortableToolActor(actors, "tool-1", { kind: "sleep.fired", key: "i0:sleep:500#1" });
    s = await activatePortableToolActor({ actors, actorId: "tool-1", handler, now: () => 1_500 });
    expect(s.wait?.kind).toBe("ask");

    await wakePortableToolActor(actors, "tool-1", {
      kind: "ask.answered",
      key: s.wait!.key,
      answer: "yes",
    });
    s = await activatePortableToolActor({ actors, actorId: "tool-1", handler, now: () => 1_600 });
    expect(s.wait?.kind).toBe("hook");

    await wakePortableToolActor(actors, "tool-1", {
      kind: "hook.received",
      key: s.wait!.key,
      payload: { ok: true },
    });
    s = await activatePortableToolActor({ actors, actorId: "tool-1", handler, now: () => 1_700 });
    expect(s.wait?.kind).toBe("agent");

    await wakePortableToolActor(actors, "tool-1", {
      kind: "agent.completed",
      key: s.wait!.key,
      output: "done",
    });
    s = await activatePortableToolActor({ actors, actorId: "tool-1", handler, now: () => 1_800 });
    expect(s.status).toBe("done");
    expect(s.output).toBe("rcpt-42:AB:yes:true:done");
    expect(chargeCalls).toBe(1);
    expect(parallelCalls).toBe(2);
  });

  it("retries flaky ctx.step with backoff alarm and supports continueAsNew + cancellation", async () => {
    const actors = storeActors(createMemorySessionStorage());
    let attempts = 0;

    const handler: PortableToolHandler<{ step: number }, number> = async (input, ctx) => {
      const value = await ctx.step(
        "flaky",
        () => {
          attempts += 1;
          if (attempts === 1) throw new Error("transient");
          return input.step + 1;
        },
        { retries: 2, backoffMs: 100 },
      );
      if (value < 3) ctx.continueAsNew({ step: value });
      return value;
    };

    let s = await activatePortableToolActor({
      actors,
      actorId: "tool-retry",
      handler,
      initialInput: { step: 0 },
      now: () => 10_000,
    });
    expect(s.status).toBe("suspended");
    expect(s.wait).toEqual({
      kind: "retry-step",
      key: "i0:step:flaky#1",
      wakeAt: 10_100,
      attempt: 1,
    });

    await wakePortableToolActor(actors, "tool-retry", {
      kind: "retry.fired",
      key: "i0:step:flaky#1",
    });
    s = await activatePortableToolActor({
      actors,
      actorId: "tool-retry",
      handler,
      now: () => 10_100,
    });
    expect(s.status).toBe("done");
    expect(s.output).toBe(3);
    expect(s.journal.iteration).toBe(2);

    const sleepingHandler: PortableToolHandler<void, void> = async (_input, ctx) => {
      await ctx.sleep(60_000);
    };
    await activatePortableToolActor({
      actors,
      actorId: "tool-cancel",
      handler: sleepingHandler,
      initialInput: undefined,
    });
    await cancelPortableToolActor(actors, "tool-cancel");
    const cancelled = await activatePortableToolActor({
      actors,
      actorId: "tool-cancel",
      handler: sleepingHandler,
    });
    expect(cancelled.status).toBe("cancelled");
  });

  it("runs the exact same handler identically on the workflow() bridge", async () => {
    let sideEffects = 0;
    const handler: PortableToolHandler<{ n: number }, string> = async (input, ctx) => {
      const v = await ctx.step("compute", () => {
        sideEffects += 1;
        return input.n * 2;
      });
      await ctx.sleep(50);
      const ans = await ctx.ask<string>({ prompt: "ok?" });
      return `${v}:${ans}`;
    };

    const sleeps: number[] = [];
    const driver: PortableToolWorkflowDriver = {
      runActivationStep: (fn) => fn(),
      async sleepUntil(wakeAt) {
        sleeps.push(wakeAt);
      },
      async awaitHook() {
        return null;
      },
      async awaitAsk() {
        return "approved";
      },
      async awaitAgent() {
        return null;
      },
    };

    const output = await runPortableToolOnWorkflow({
      driver,
      handler,
      input: { n: 21 },
      now: () => 100,
    });
    expect(output).toBe("42:approved");
    expect(sideEffects).toBe(1);
    expect(sleeps).toEqual([150]);
  });

  it("runs nested ctx.step() inline without replay counter drift and rejects suspending inside ctx.step()", async () => {
    const actors = storeActors(createMemorySessionStorage());
    let outerRuns = 0;
    const handler: PortableToolHandler<Record<string, never>, string> = async (_input, ctx) => {
      const a = await ctx.step("outer", async () => {
        outerRuns += 1;
        return await ctx.step("fetch", () => "inner");
      });
      await ctx.sleep(100);
      const b = await ctx.step("fetch", () => "sibling");
      return `${a}:${b}`;
    };

    const s1 = await activatePortableToolActor({
      actors,
      actorId: "tool-nested",
      handler,
      initialInput: {},
      now: () => 1_000,
    });
    expect(s1.status).toBe("suspended");
    if (s1.status !== "suspended" || s1.wait?.kind !== "sleep") return;

    await wakePortableToolActor(actors, "tool-nested", {
      kind: "sleep.fired",
      key: s1.wait.key,
    });
    const s2 = await activatePortableToolActor({
      actors,
      actorId: "tool-nested",
      handler,
      now: () => 1_100,
    });
    expect(s2.status).toBe("done");
    expect(s2.output).toBe("inner:sibling");
    expect(outerRuns).toBe(1);

    const bad = await activatePortableToolActor({
      actors,
      actorId: "tool-nested-sleep",
      handler: async (_input, ctx) =>
        await ctx.step("outer", async () => {
          await ctx.sleep(100);
          return "unreachable";
        }),
      initialInput: {},
    });
    expect(bad.status).toBe("failed");
    expect(bad.errorMessage).toMatch(/Cannot call ctx\.sleep\(\) inside ctx\.step\(\)/u);
  });
});
