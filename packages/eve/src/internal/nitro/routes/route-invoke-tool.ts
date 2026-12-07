import type { InvokeToolFn } from "#channel/invoke-tool.js";
import { withAgentApprovalOnEntries } from "#approval/agent.js";
import { resolveAgentApproval } from "#execution/effective-agent-config.js";
import {
  invokeTool,
  type InvokeToolManifest,
  type InvokeToolRuntime,
} from "#execution/invoke-tool.js";
import { createNodeHarnessTools } from "#execution/node-step.js";
import { resolveWorkflowCallbackBaseUrl } from "#execution/workflow-callback-url.js";
import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import { materializeCompiledArtifactsSource } from "#runtime/compiled-artifacts-override.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { AgentNodeBundle } from "#runtime/graph.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import type { InvokeToolTraceOrigin } from "#tracing/eve/invoke-tool-span.js";

function invokeToolRuntimeFromBundle(input: {
  readonly bundle: AgentNodeBundle;
  readonly callbackBaseUrl: string;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly manifest: InvokeToolManifest;
}): LoadedInvokeToolRuntime {
  const node = input.bundle.graph.root;
  const tools = withAgentApprovalOnEntries(
    createNodeHarnessTools({ node }),
    resolveAgentApproval(input.bundle),
  );
  return {
    ...(input.bundle.appRoot !== undefined && { appRoot: input.bundle.appRoot }),
    bundle: input.bundle,
    callbackBaseUrl: input.callbackBaseUrl,
    compiledArtifactsSource: input.compiledArtifactsSource,
    manifest: input.manifest,
    nodeId: node.nodeId,
    ...(input.bundle.sandboxPreparedArtifacts !== undefined && {
      preparedArtifacts: input.bundle.sandboxPreparedArtifacts,
    }),
    sandboxRegistry: node.sandboxRegistry,
    tools,
  };
}

export function createRouteInvokeTool(input: {
  readonly agentName: string;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly config: NitroArtifactsConfig;
  readonly origin?: InvokeToolTraceOrigin;
  readonly requestUrl: string;
}): InvokeToolFn {
  let runtime: Promise<LoadedInvokeToolRuntime> | undefined;
  return async (name, toolInput, options) => {
    const inProcess =
      input.config.kind === "development" && input.config.inProcess !== undefined
        ? input.config.inProcess
        : undefined;
    if (inProcess !== undefined) {
      await inProcess.getAgent().sandbox();
    }
    const callbackBaseUrl = resolveWorkflowCallbackBaseUrl(new URL(input.requestUrl).origin);
    runtime ??= loadInvokeToolRuntime({
      callbackBaseUrl,
      compiledArtifactsSource: input.compiledArtifactsSource,
    }).catch((error: unknown) => {
      runtime = undefined;
      throw error;
    });
    const loaded = await runtime;
    return await invokeTool(
      { ...loaded, agentName: input.agentName, origin: input.origin },
      name,
      toolInput,
      options,
    );
  };
}

export type LoadedInvokeToolRuntime = Omit<InvokeToolRuntime, "agentName" | "origin">;

export async function loadInvokeToolRuntime(input: {
  readonly callbackBaseUrl: string;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}): Promise<LoadedInvokeToolRuntime> {
  const compiledArtifactsSource = await materializeCompiledArtifactsSource(
    input.compiledArtifactsSource,
  );
  const [bundle, manifest] = await Promise.all([
    getCompiledRuntimeAgentBundle({ compiledArtifactsSource }),
    loadCompiledManifest({ compiledArtifactsSource }),
  ]);
  return invokeToolRuntimeFromBundle({
    bundle,
    callbackBaseUrl: input.callbackBaseUrl,
    compiledArtifactsSource,
    manifest,
  });
}
