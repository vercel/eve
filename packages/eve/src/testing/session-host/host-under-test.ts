import type { AnyEventRequest } from "@workflow/world";
import { vi } from "vitest";

import { forgetSessionLive } from "#definitions/cached-slot.js";
import { forgetRunnableOwnerRun } from "#hosts/workflow/session-inbox/runnable-owner.js";
import { workflowToolRunWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import { cancelRun } from "#hosts/workflow/runtime/runtime.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { currentTestWorld } from "#testing/workflow-test-world.js";

import type {
  HostCapabilities,
  HostSetup,
  HostUnderTest,
  SessionHostKind,
  StepFaultPlan,
} from "./in-process-host.js";
export {
  inProcessHost,
  type CompletingStep,
  type HostCapabilities,
  type HostOptionalMethods,
  type HostSetup,
  type HostUnderTest,
  type SessionHostKind,
  type StepFaultPlan,
} from "./in-process-host.js";

const WORKFLOW_CAPABILITIES: HostCapabilities = {
  externalCancel: true,
  durable: true,
  moves: true,
  restart: true,
  retries: true,
  rewriteRunAttributes: true,
  runSpecVersion: true,
  runStatus: true,
  stamps: true,
  storedWaits: true,
};

export const workflowHost: SessionHostKind = {
  capabilities: WORKFLOW_CAPABILITIES,
  make: makeWorkflowHost,
};

const WORKFLOW_STREAM_NAME = Symbol.for("WORKFLOW_STREAM_NAME");

async function makeWorkflowHost(setup: HostSetup = {}): Promise<HostUnderTest> {
  const testWorld = currentTestWorld();
  const failed = { writes: 0 };
  const faults =
    setup.faults === undefined ? undefined : workflowFaults(testWorld, setup.faults, failed);
  const restart = async (options?: { readonly beforeStart?: () => Promise<void> }) => {
    const recovered = await testWorld.restart(options);
    for (const runId of recovered) {
      forgetSessionLive(runId);
      forgetRunnableOwnerRun(runId);
    }
  };
  let runtime: ReturnType<typeof createWorkflowRuntime>;
  try {
    if (setup.specVersion !== undefined) {
      vi.stubEnv("WORKFLOW_SPEC_VERSION", setup.specVersion);
      await restart();
    }
    runtime = createWorkflowRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
  } catch (error) {
    faults?.restore();
    if (setup.specVersion !== undefined) vi.unstubAllEnvs();
    throw error;
  }
  return {
    name: "workflow",
    runtime,
    capabilities: WORKFLOW_CAPABILITIES,
    settled: () => testWorld.idle(),
    failedWrites: () => failed.writes,
    async workflowRunsStarted() {
      const runs = await testWorld.world.runs.list({
        pagination: { limit: 100 },
        resolveData: "none",
        workflowName: workflowToolRunWorkflowReference.workflowId,
      });
      return runs.data.length;
    },
    async restart(options) {
      faults?.restore();
      await restart(options);
    },
    async cancelRunOutsideEve(sessionId) {
      await cancelRun(testWorld.world, sessionId);
    },
    storedWaits: () => testWorld.storedWaits(),
    runStatus: async (runId) =>
      (await testWorld.world.runs.get(runId, { resolveData: "none" })).status,
    runSpecVersion: async (runId) =>
      (await testWorld.world.runs.get(runId, { resolveData: "none" })).specVersion,
    rewriteRunAttributes: (runId, patch) => testWorld.rewriteRunAttributes(runId, patch),
    async dispose() {
      faults?.restore();
      await testWorld.idle();
      for (const runId of await testWorld.activeRunIds()) {
        await cancelRun(testWorld.world, runId).catch(() => {});
      }
      await testWorld.idle();
      if (setup.specVersion !== undefined) {
        vi.unstubAllEnvs();
        await restart();
      }
    },
  };
}

function workflowFaults(
  testWorld: ReturnType<typeof currentTestWorld>,
  plan: StepFaultPlan,
  failed: { writes: number },
) {
  const { world } = testWorld;
  const createBatch = world.events.createBatch;
  world.events.createBatch = undefined;
  const create = world.events.create.bind(world.events);
  let failingWrites = plan.failFirstWrites ?? 0;
  let failNextWrite = false;
  const writerSpy =
    failingWrites > 0
      ? (() => {
          const getWriter = WritableStream.prototype.getWriter;
          return vi.spyOn(WritableStream.prototype, "getWriter").mockImplementation(function (
            this: WritableStream<Uint8Array>,
          ) {
            const writer = getWriter.call(this);
            const streamName = Reflect.get(this, WORKFLOW_STREAM_NAME);
            if (typeof streamName !== "string" || !streamName.endsWith("_user")) return writer;
            const write = writer.write.bind(writer);
            writer.write = async (chunk) => {
              if (failNextWrite) {
                failNextWrite = false;
                failed.writes += 1;
                throw new Error("The session stream is unavailable");
              }
              return await write(chunk);
            };
            return writer;
          });
        })()
      : undefined;
  const eventSpy = vi.spyOn(world.events, "create").mockImplementation(async (...args) => {
    const [runId, event] = args as [string, AnyEventRequest];
    const stepName =
      event.eventType === "step_started" || event.eventType === "step_completed"
        ? String((event.eventData as { stepName?: string }).stepName)
        : undefined;
    if (event.eventType === "step_started" && stepName?.includes("turnStep") && failingWrites > 0) {
      failingWrites -= 1;
      failNextWrite = true;
    }
    if (
      event.eventType === "step_completed" &&
      stepName !== undefined &&
      plan.loseCompletion?.({ name: stepName, runId }) === true
    ) {
      forgetSessionLive(runId);
      testWorld.redeliverNextFailure();
      throw new Error("Process exited after publication, before checkpoint");
    }
    return await create(...args);
  });
  return {
    restore() {
      eventSpy.mockRestore();
      writerSpy?.mockRestore();
      world.events.createBatch = createBatch;
    },
  };
}
