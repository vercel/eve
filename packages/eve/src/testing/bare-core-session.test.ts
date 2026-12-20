import { describe, expect, it } from "vitest";

import { defineInternalHarness, defineHarness } from "#shared/harness-definition.js";
import { createBareCoreTestSession, testHarnessStage } from "#testing/bare-core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#embed/bare-core-agent.js";

describe("bare-core-session test primitives", () => {
  it("runs a bare core session with send(), events(), and mock sandbox", async () => {
    const scripted = createScriptedModel(["Hello from bare core."]);
    const session = createBareCoreTestSession({
      model: scripted.model,
      sandbox: true,
    });
    const result = await session.send("Hi");
    const events = await session.events();

    expect(result.status).toBe("idle");
    expect(session.sandbox).toBeDefined();
    expect(events.some((event) => event.type === "turn.settled")).toBe(true);
  });

  it("invokes pure defineHarness stages directly via testHarnessStage", async () => {
    const layer = defineInternalHarness({
      instructions: () => ["Be concise."],
      projectToolOutput: async (_ctx, below) => {
        const base = await below();
        return base.type === "text" ? { type: "text", value: `[redacted] ${base.value}` } : base;
      },
      provideTools: {
        ping: defineTool({
          description: "Ping.",
          execute: async () => "pong",
          inputSchema: {},
        }),
      },
      request: async (_ctx, below) => {
        const req = await below();
        return { ...req, instructions: [...req.instructions, { role: "system", text: "Added." }] };
      },
      scheduleToolCalls: (_ctx, calls) => calls.map(() => ({ eager: false, lock: "serial" })),
    });

    const draft = (await testHarnessStage(layer, { stage: "tools" })) as {
      tools(): Promise<{ entries: ReadonlyMap<string, unknown> }>;
    };
    expect((await draft.tools()).entries.has("ping")).toBe(true);

    const shaped = (await testHarnessStage(layer, {
      request: { instructions: [], messages: [], tools: {} },
      stage: "request",
    })) as { instructions: readonly { text: string }[] };
    expect(shaped.instructions.map((entry) => entry.text)).toContain("Added.");

    const projected = (await testHarnessStage(layer, {
      output: { type: "text", value: "ok" },
      stage: "projectToolOutput",
      toolName: "ping",
    })) as { output: { type: string; value: string } };
    expect(projected.output).toEqual({ type: "text", value: "[redacted] ok" });

    const schedule = (await testHarnessStage(layer, {
      calls: [{ input: {}, toolCallId: "c1", toolName: "ping" }],
      stage: "scheduleToolCalls",
    })) as ReadonlyMap<string, { eager?: boolean; lock?: string }>;
    expect(schedule.get("c1")).toEqual({ eager: false, lock: "serial" });
  });

  it("supports public defineHarness layers in testHarnessStage", async () => {
    const layer = defineHarness({
      request: async (_ctx, below) => {
        const req = await below();
        return { ...req, providerOptions: { test: { flag: true } } };
      },
    });
    const shaped = (await testHarnessStage(layer, {
      request: { instructions: [], messages: [], tools: {} },
      stage: "request",
    })) as { providerOptions?: Record<string, unknown> };
    expect(shaped.providerOptions).toEqual({ test: { flag: true } });
  });
});
