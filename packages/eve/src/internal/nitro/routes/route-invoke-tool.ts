import type { InvokeToolFn } from "#channel/invoke-tool.js";
import { withAgentApprovalOnEntries } from "#approval/agent.js";
import { resolveAgentApproval } from "#approval/resolve-approval.js";
import { invokeTool, type InvokeToolRuntime } from "#execution/invoke-tool.js";
import { createNodeHarnessTools } from "#execution/node-step.js";
import { resolveWorkflowCallbackBaseUrl } from "#execution/workflow-callback-url.js";
import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import { materializeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-override.js";
import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { AgentNodeBundle } from "#compiler/resolve/graph.js";
import { getCompiledRuntimeAgentBundle } from "#execution/session/compiled-agent-cache.js";
import type { InvokeToolTraceOrigin } from "#instrumentation/tracing/eve/invoke-tool-span.js";

function invokeToolRuntimeFromBundle(input: {
  readonly bundle: AgentNodeBundle;
  readonly callbackBaseUrl: string;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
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
    manifest: { tools: node.agent.tools },
    nodeId: node.nodeId,
    prepareSandboxes: input.bundle.prepareSandboxes,
    preparedArtifacts: input.bundle.sandboxPreparedArtifacts,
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
    const callbackBaseUrl = resolveWorkflowCallbackBaseUrl(new URL(input.requestUrl).origin);
    runtime ??= loadInvokeToolRuntime({
      bundle:
        input.config.kind === "development"
          ? input.config.inProcess?.getAgent().compiled
          : undefined,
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
  readonly bundle?: AgentNodeBundle;
  readonly callbackBaseUrl: string;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}): Promise<LoadedInvokeToolRuntime> {
  const compiledArtifactsSource =
    input.bundle?.compiledArtifactsSource ??
    (await materializeCompiledArtifactsSource(input.compiledArtifactsSource));
  const bundle = input.bundle ?? (await getCompiledRuntimeAgentBundle({ compiledArtifactsSource }));
  return invokeToolRuntimeFromBundle({
    bundle,
    callbackBaseUrl: input.callbackBaseUrl,
    compiledArtifactsSource,
  });
}
