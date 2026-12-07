import type { SessionStreamEvent } from "#protocol/session-event.js";
import { describe, expect, it } from "vitest";

import { buildAgentGraph } from "#agent-graph/build.js";
import type { ChannelAdapter } from "#channel/adapter.js";
import { expectScheduleRun, SCHEDULE_ADAPTER_KIND, ScheduleDispatcher } from "#channel/schedule.js";
import type { RunHandle, Runtime } from "#channel/types.js";
import { compileAgentManifestWithModuleGraph } from "#compiler/normalize-manifest.js";
import { ContextContainer } from "#context/container.js";
import { fromAgentGraph } from "#definitions/compiled-agent.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { loadCompiledModuleMapFromAuthoredSource } from "#internal/authored-module-map-loader.js";
import { buildMemoryAgentProject } from "#internal/testing/memory-agent-source.js";
import { createMemoryRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { loadResolvedModuleExport } from "#runtime/resolve-helpers.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";
import { createScheduleRegistrations } from "#runtime/schedules/register.js";
import {
  loadResolvedCompiledScheduleByTaskName,
  loadResolvedCompiledSchedules,
} from "#runtime/schedules/resolve-schedule.js";
import { ChannelKey, SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { createRuntimeSession, withRuntimeSession } from "#runtime/sessions/runtime-session.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import { createPrewarmedAgentGraph } from "#agent-graph/build.js";
import { createModelMetadata } from "#internal/model-catalog.js";

interface CapturedRun {
  readonly adapter: ChannelAdapter;
  readonly input: { readonly message: string };
}

function createCapturingRuntime(captured: CapturedRun[]): Runtime {
  return {
    async createSession(input) {
      captured.push({
        adapter: input.adapter,
        input: input.input as { message: string },
      });

      const handle: RunHandle = {
        events: new ReadableStream<SessionStreamEvent>(),
        sessionId: "scenario-session",
      };
      return handle;
    },
    async dispatchContinuation() {
      throw new Error("dispatchContinuation should not be called in this scenario");
    },
    async dispatchSession() {
      throw new Error("dispatchSession should not be called in this scenario");
    },
    async getLineStream() {
      return new ReadableStream();
    },
    async getEventStream() {
      return new ReadableStream<SessionStreamEvent>();
    },
    async getStreamTailIndex() {
      return -1;
    },
    async resolveContinuation() {
      throw new Error("resolveContinuation should not be called in this scenario");
    },
  };
}

async function simulateStepBoundary(
  adapter: ChannelAdapter,
  agent: SessionAgent,
): Promise<ChannelAdapter> {
  const codec = ChannelKey.codec;
  if (codec === undefined) {
    throw new Error("ChannelKey codec missing — runtime cannot rehydrate adapters.");
  }

  const serialized = codec.serialize(adapter);
  const ctx = new ContextContainer();
  ctx.set(SessionAgentKey, agent);

  return await codec.deserialize(serialized, ctx);
}

describe("schedule trigger end-to-end (channel-less schedules)", () => {
  it("rehydrates a markdown schedule's adapter after a workflow step boundary", async () => {
    const project = buildMemoryAgentProject({
      agentFiles: {
        "instructions.md": "You are a precise assistant.\n",
        "schedules/cleanup.md": '---\ncron: "0 0 * * 0"\n---\nClean up stale data.\n',
      },
      packageName: "schedule-trigger-md",
    });
    const discovered = await discoverAgent({
      agentRoot: project.agentRoot,
      appRoot: project.appRoot,
      source: project.source,
    });
    const { manifest } = await compileAgentManifestWithModuleGraph(discovered.manifest);
    const moduleMap = await loadCompiledModuleMapFromAuthoredSource({ manifest });
    const resolvedGraph = await resolveRuntimeAgentGraph({ manifest, moduleMap });
    const modelMetadata = createModelMetadata({
      catalog: { models: [], providerAliases: {} },
      fetchedAt: "2026-01-01T00:00:00.000Z",
    });
    const compiledArtifactsSource = createMemoryRuntimeCompiledArtifactsSource({
      appRoot: project.appRoot,
      id: "schedule-trigger-md",
      manifest,
      metadata: null,
      modelMetadata,
    });
    const graph = createPrewarmedAgentGraph({
      appRoot: project.appRoot,
      channelRoutes: manifest.channelRoutes,
      compiledArtifactsSource,
      id: "schedule-trigger-md",
      modelMetadata,
      resolvedGraph,
    });

    await withRuntimeSession(createRuntimeSession("schedule-trigger-md"), async () => {
      const schedules = await loadResolvedCompiledSchedules({ compiledArtifactsSource });
      expect(schedules.map((s) => s.name)).toEqual(["cleanup"]);
      expect(schedules[0]?.sourceKind).toBe("markdown");
      expect(schedules[0]?.hasRun).toBe(false);

      const registrations = createScheduleRegistrations(schedules);
      expect(registrations).toHaveLength(1);
      const schedule = await loadResolvedCompiledScheduleByTaskName(registrations[0]!.taskName, {
        compiledArtifactsSource,
      });

      const captured: CapturedRun[] = [];
      const dispatcher = new ScheduleDispatcher({
        runtime: createCapturingRuntime(captured),
        channels: graph.root.channels,
      });

      await dispatcher.trigger({
        scheduleId: schedule.name,
        ...(schedule.markdown !== undefined && { markdown: schedule.markdown }),
      });

      expect(captured).toHaveLength(1);
      expect(captured[0]!.input).toEqual({ message: "Clean up stale data." });
      expect(captured[0]!.adapter.kind).toBe(SCHEDULE_ADAPTER_KIND);

      const rehydrated = await simulateStepBoundary(captured[0]!.adapter, fromAgentGraph(graph));
      expect(rehydrated).toMatchObject({ kind: SCHEDULE_ADAPTER_KIND, state: {} });
    });
  });

  it("rehydrates a TypeScript schedule's adapter when the schedule has no channel", async () => {
    const graph = await buildAgentGraph({
      root: {
        instructions: "You are a precise assistant.\n",
        model: "openai/gpt-5.4",
        schedules: {
          heartbeat: { cron: "*/1 * * * *", content: "Heartbeat — no channel." },
        },
      },
    });
    const { compiledArtifactsSource } = graph;

    await withRuntimeSession(createRuntimeSession("schedule-trigger-ts"), async () => {
      const schedules = await loadResolvedCompiledSchedules({ compiledArtifactsSource });
      expect(schedules.map((s) => s.name)).toEqual(["heartbeat"]);
      expect(schedules[0]?.sourceKind).toBe("module");
      expect(schedules[0]?.hasRun).toBe(false);

      const registrations = createScheduleRegistrations(schedules);
      const schedule = await loadResolvedCompiledScheduleByTaskName(registrations[0]!.taskName, {
        compiledArtifactsSource,
      });

      const captured: CapturedRun[] = [];
      const dispatcher = new ScheduleDispatcher({
        runtime: createCapturingRuntime(captured),
        channels: graph.root.channels,
      });

      await dispatcher.trigger({
        scheduleId: schedule.name,
        ...(schedule.markdown !== undefined && { markdown: schedule.markdown }),
      });

      expect(captured).toHaveLength(1);
      expect(captured[0]!.adapter.kind).toBe(SCHEDULE_ADAPTER_KIND);

      const rehydrated = await simulateStepBoundary(captured[0]!.adapter, fromAgentGraph(graph));
      expect(rehydrated).toMatchObject({ kind: SCHEDULE_ADAPTER_KIND, state: {} });
    });
  });

  it("loads the default export of a TypeScript schedule with a run() handler", async () => {
    const graph = await buildAgentGraph({
      root: {
        instructions: "You are a precise assistant.\n",
        model: "openai/gpt-5.4",
        schedules: {
          "daily-digest": {
            cron: "0 9 * * 1-5",
            async run({ waitUntil }: { readonly waitUntil: (promise: Promise<unknown>) => void }) {
              waitUntil(Promise.resolve());
            },
          },
        },
      },
    });
    const { compiledArtifactsSource } = graph;

    await withRuntimeSession(createRuntimeSession("schedule-trigger-run"), async () => {
      const schedules = await loadResolvedCompiledSchedules({ compiledArtifactsSource });
      expect(schedules.map((s) => s.name)).toEqual(["daily-digest"]);
      expect(schedules[0]?.sourceKind).toBe("module");
      expect(schedules[0]?.hasRun).toBe(true);

      const registrations = createScheduleRegistrations(schedules);
      expect(registrations).toHaveLength(1);
      const schedule = await loadResolvedCompiledScheduleByTaskName(registrations[0]!.taskName, {
        compiledArtifactsSource,
      });

      const exportValue = await loadResolvedModuleExport({
        definition: {
          logicalPath: schedule.logicalPath,
          sourceId: schedule.sourceId,
        },
        kindLabel: "schedule",
        moduleMap: graph.moduleMap!,
        nodeId: undefined,
      });
      const run = expectScheduleRun(exportValue, schedule.logicalPath, undefined);

      const captured: CapturedRun[] = [];
      const dispatcher = new ScheduleDispatcher({
        runtime: createCapturingRuntime(captured),
        channels: graph.root.channels,
      });

      await dispatcher.trigger({
        scheduleId: schedule.name,
        run,
      });

      expect(captured).toHaveLength(0);
    });
  });
});
