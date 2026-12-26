import type { SessionStreamEvent } from "#protocol/session-event.js";
import { describe, expect, it } from "vitest";

import type { ChannelAdapter } from "#channel/adapter.js";
import { SCHEDULE_ADAPTER_KIND, ScheduleDispatcher } from "#channel/schedule.js";
import type { RunHandle, Runtime } from "#channel/types.js";
import { ContextContainer } from "#context/container.js";
import { defineSchedule } from "#definitions/authoring/schedule.js";
import { ChannelKey, SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { holdSessionAgent, type SessionAgent } from "#execution/session/session-agent.js";
import { createScheduleRegistrations } from "#schedules/runtime/register.js";
import {
  loadResolvedCompiledScheduleByTaskName,
  loadResolvedCompiledSchedules,
} from "#schedules/runtime/resolve-schedule.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";

interface CapturedRun {
  readonly adapter: ChannelAdapter;
  readonly input: { readonly message: string };
}

function createCapturingRuntime(captured: CapturedRun[]): Runtime {
  return {
    async createSession(input: Parameters<Runtime["createSession"]>[0]) {
      captured.push({
        adapter: input.adapter,
        input: input.input as { message: string },
      });

      const handle: RunHandle = {
        events: new ReadableStream<SessionStreamEvent>({
          start(controller) {
            controller.close();
          },
        }),
        sessionId: "sess_schedule",
      };
      return handle;
    },
    async dispatchContinuation() {
      throw new Error("not used in this test");
    },
    async dispatchSession() {
      throw new Error("not used in this test");
    },
    async getEventStream() {
      throw new Error("not used in this test");
    },
    async getLineStream() {
      throw new Error("not used in this test");
    },
    async getStreamTailIndex() {
      throw new Error("not used in this test");
    },
    async resolveContinuation() {
      return undefined;
    },
  };
}

async function simulateStepBoundary(
  adapter: ChannelAdapter,
  agent: SessionAgent,
): Promise<ChannelAdapter> {
  const release = agent.reference.kind === "runtime" ? holdSessionAgent(agent) : () => {};
  try {
    const ctx = new ContextContainer();
    ctx.set(SessionAgentKey, agent);
    ctx.set(ChannelKey, adapter);
    const { serializeContext, deserializeContext } =
      await import("#execution/session/serialize-context.js");
    const serialized = serializeContext(ctx);
    const restored = await deserializeContext(serialized);
    return restored.require(ChannelKey);
  } finally {
    release();
  }
}

describe("schedule trigger end-to-end", () => {
  it("loads and dispatches a schedule with a markdown prompt and rehydrates its adapter", async () => {
    const { agent, compiledArtifactsSource } = await compileFromMemory({
      instructions: "You are a precise assistant.\n",
      model: "openai/gpt-5.4",
      name: "schedule-trigger-md",
      schedules: {
        cleanup: defineSchedule({
          content: "Clean up stale data.",
          cron: "0 0 * * *",
        }),
      },
    });

    await withRuntimeSession(createRuntimeSession("schedule-trigger-md"), async () => {
      const schedules = await loadResolvedCompiledSchedules({ compiledArtifactsSource });
      expect(schedules.map((s) => s.name)).toEqual(["cleanup"]);
      expect(schedules[0]?.hasRun).toBe(false);

      const registrations = createScheduleRegistrations(schedules);
      expect(registrations).toHaveLength(1);
      const schedule = await loadResolvedCompiledScheduleByTaskName(registrations[0]!.taskName, {
        compiledArtifactsSource,
      });

      const captured: CapturedRun[] = [];
      const dispatcher = new ScheduleDispatcher({
        runtime: createCapturingRuntime(captured),
        channels: agent.channels?.() ?? [],
      });

      await dispatcher.trigger({
        scheduleId: schedule.name,
        ...(schedule.markdown !== undefined && { markdown: schedule.markdown }),
      });

      expect(captured).toHaveLength(1);
      expect(captured[0]!.input).toEqual({ message: "Clean up stale data." });
      expect(captured[0]!.adapter.kind).toBe(SCHEDULE_ADAPTER_KIND);

      const rehydrated = await simulateStepBoundary(captured[0]!.adapter, agent);
      expect(rehydrated).toMatchObject({ kind: SCHEDULE_ADAPTER_KIND, state: {} });
    });
  });

  it("loads the default export of a TypeScript schedule with a run() handler", async () => {
    const { agent, compiledArtifactsSource } = await compileFromMemory({
      instructions: "You are a precise assistant.\n",
      model: "openai/gpt-5.4",
      schedules: {
        "daily-digest": defineSchedule({
          cron: "0 9 * * 1-5",
          async run({ waitUntil }) {
            waitUntil(Promise.resolve());
          },
        }),
      },
    });

    await withRuntimeSession(createRuntimeSession("schedule-trigger-run"), async () => {
      const schedules = await loadResolvedCompiledSchedules({ compiledArtifactsSource });
      expect(schedules.map((s) => s.name)).toEqual(["daily-digest"]);
      expect(schedules[0]?.hasRun).toBe(true);

      const registrations = createScheduleRegistrations(schedules);
      expect(registrations).toHaveLength(1);
      const schedule = await loadResolvedCompiledScheduleByTaskName(registrations[0]!.taskName, {
        compiledArtifactsSource,
      });
      const run = schedule.run!;

      const captured: CapturedRun[] = [];
      const dispatcher = new ScheduleDispatcher({
        runtime: createCapturingRuntime(captured),
        channels: agent.channels?.() ?? [],
      });

      await dispatcher.trigger({
        scheduleId: schedule.name,
        run,
      });

      expect(captured).toHaveLength(0);
    });
  });
});
