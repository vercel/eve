import type { Runtime } from "#channel/types.js";
import { registerInProcessRuntime } from "#execution/hosts.js";
import {
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import { registerCodeWorkflow } from "#execution/tools/workflow/code-workflows.js";
import { isDefinedModel } from "#models/definition.js";
import { createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { getRuntimeBackend } from "#hosts/runtime/internal.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import type { TestHostKind } from "#testing/test-host-kind.js";

import { questionWorkflowBodies } from "./question-workflows.js";

export interface ConformanceHost {
  readonly kind: TestHostKind;
  readonly runtime: Runtime;
  addressClaimed(continuationToken: string): Promise<boolean>;
  runningSteps(sessionId: string): Promise<string[]>;
  settled(): Promise<void>;
  cancelRunOutsideEve(sessionId: string): Promise<void>;
  dispose(): Promise<void>;
}

const IN_PROCESS_CALLBACK_BASE_URL = "http://conformance.in-process";

export async function inProcessConformanceHost(
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): Promise<ConformanceHost> {
  for (const { body, workflowId } of questionWorkflowBodies()) {
    registerCodeWorkflow(workflowId, body);
  }
  const agent = await resolveSessionAgentFromSource({ compiledArtifactsSource });
  const channels = agent.config?.channels;
  const embedded = createAgent(agent.config!, {
    callbackBaseUrl: IN_PROCESS_CALLBACK_BASE_URL,
    ...(channels !== undefined &&
      Object.keys(channels).length > 0 && { channels: channels as never }),
    resolveModel: async (id) => {
      const resolved = await (agent.resolveModel ?? resolveRuntimeModelReference)({ id });
      return isDefinedModel(resolved) ? resolved.id : resolved;
    },
  });
  const backend = getRuntimeBackend(embedded);
  const inner = createEmbeddedRuntime(embedded);
  const sessionIds = new Set<string>();
  const runtime: Runtime = {
    ...inner,
    createSession: async (input) => {
      const handle = await inner.createSession(input);
      sessionIds.add(handle.sessionId);
      return handle;
    },
  };
  const releaseRuntime = registerInProcessRuntime(runtime);
  return {
    kind: "in-process",
    runtime,
    addressClaimed: async (continuationToken) =>
      (await runtime.resolveContinuation(continuationToken)) !== undefined,
    runningSteps: async (sessionId) => {
      const record = await backend.readRecord(sessionId);
      return record?.ownerId !== undefined ? ["turn step (running)"] : [];
    },
    settled: async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const records = await Promise.all([...sessionIds].map((id) => backend.readRecord(id)));
        const busy = records.some(
          (record) =>
            record !== undefined &&
            (record.ownerId !== undefined || record.hasRunnableWork === true),
        );
        if (!busy) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    cancelRunOutsideEve: async () => {
      throw new Error("An in-process session has no run to cancel outside eve.");
    },
    dispose: async () => {
      releaseRuntime();
      await embedded.close();
    },
  };
}
