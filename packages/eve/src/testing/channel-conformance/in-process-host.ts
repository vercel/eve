import type { Runtime } from "#channel/types.js";
import {
  registerInProcessRun,
  registerInProcessRuntime,
  registerInProcessSubscriptions,
} from "#execution/hosts.js";
import {
  INVOCATION_OWNER_ATTRIBUTE,
  INVOCATION_TOKEN_ATTRIBUTE,
} from "#execution/invocation/metadata.js";
import { SESSION_AGENT_ATTRIBUTE } from "#execution/request-agent.js";
import {
  SESSION_MEMBERS_ATTRIBUTE,
  sessionAddressAttributes,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import {
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createInProcessSubscriptionOwners } from "#execution/subscriptions/in-process-owners.js";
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
  const runCleanups: Array<() => void> = [];
  let closed = false;
  const agentId = agent.reference.kind === "runtime" ? agent.reference.id : undefined;
  const runtime: Runtime = {
    ...inner,
    createSession: async (input) => {
      const handle = await inner.createSession(input);
      if (!sessionIds.has(handle.sessionId)) {
        sessionIds.add(handle.sessionId);
        const createdAt = new Date();
        const externalInvocation = input.externalInvocation;
        const attributes: Record<string, string> = {
          [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute(input),
          ...(input.parent === undefined ? sessionAddressAttributes(input.continuationToken) : {}),
          ...(externalInvocation !== undefined && {
            [INVOCATION_OWNER_ATTRIBUTE]: externalInvocation.ownerKey,
            [INVOCATION_TOKEN_ATTRIBUTE]: externalInvocation.continuationToken,
          }),
          ...(agentId !== undefined && { [SESSION_AGENT_ATTRIBUTE]: agentId }),
        };
        runCleanups.push(
          registerInProcessRun(handle.sessionId, () => ({
            attributes,
            createdAt,
            runId: handle.sessionId,
            status: closed ? "completed" : "running",
          })),
        );
      }
      return handle;
    },
  };
  const releaseRuntime = registerInProcessRuntime(runtime);
  const subscriptions = createInProcessSubscriptionOwners();
  const releaseSubscriptions = registerInProcessSubscriptions(subscriptions.owners);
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
      closed = true;
      releaseSubscriptions();
      subscriptions.close();
      releaseRuntime();
      await embedded.close();
      for (const cleanup of runCleanups.splice(0)) cleanup();
    },
  };
}
