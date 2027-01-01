import { composeCatalogEntry } from "#approval/agent.js";
import type { InvokeToolFn } from "#channel/invoke-tool.js";
import type { InvocableToolCandidate } from "#channel/tool-eligibility.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import { invokeTool, type InvokeToolRuntime } from "#execution/invoke-tool.js";
import {
  materializeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { resolveWorkflowCallbackBaseUrl } from "#execution/workflow-callback-url.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { toServerCoreAgentInput } from "#hosts/runtime/lower-agent-config.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessToolMap } from "#harness/types.js";
import type { InvokeToolTraceOrigin } from "#instrumentation/tracing/eve/invoke-tool-span.js";
import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";

async function invokeToolRuntimeFromAgent(input: {
  readonly agent: SessionAgent;
  readonly callbackBaseUrl: string;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
}): Promise<LoadedInvokeToolRuntime> {
  const staticTools =
    input.agent.config !== undefined
      ? createCoreAgent(
          toServerCoreAgentInput(
            input.agent.config,
            input.agent.name ?? input.agent.id,
            undefined,
            undefined,
            input.agent.appRoot !== undefined ? { appRoot: input.agent.appRoot } : undefined,
          ),
        ).tools
      : new Map<string, HarnessToolDefinition>();
  const rawTools = new Map<string, HarnessToolDefinition>();
  const manifestTools: InvocableToolCandidate[] = [];
  for (const [name, definition] of staticTools) {
    rawTools.set(name, definition);
    manifestTools.push({
      ...(definition.behavior?.handling?.kind === "provider-tool" && {
        behavior: {
          availability: definition.behavior.availability,
          handling: definition.behavior.handling,
        },
      }),
      execute: definition.execute,
      name,
      owner: definition.frameworkTool
        ? { feature: "eve", kind: "framework" }
        : { kind: "application" },
      sourceId: `tool:${name}`,
    });
  }
  const agentApproval = input.agent.config?.approval;
  const tools: HarnessToolMap = new Map(
    [...rawTools].map(([name, definition]) => [
      name,
      composeCatalogEntry(definition, agentApproval),
    ]),
  );
  const sandbox = await input.agent.sandbox();
  return {
    ...(input.agent.appRoot !== undefined && { appRoot: input.agent.appRoot }),
    agent: input.agent,
    callbackBaseUrl: input.callbackBaseUrl,
    compiledArtifactsSource: input.compiledArtifactsSource,
    manifest: { tools: manifestTools },
    nodeId: input.agent.nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID,
    prepareSandboxes: sandbox?.template.prepareSandboxes,
    preparedArtifacts: sandbox?.template.preparedArtifacts,
    sandboxRegistry:
      sandbox?.registry ?? ({ sandbox: { definition: { kind: "parent" } } } as never),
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
      agent: input.config.kind === "development" ? input.config.inProcess?.getAgent() : undefined,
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
  readonly agent?: SessionAgent;
  readonly callbackBaseUrl: string;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}): Promise<LoadedInvokeToolRuntime> {
  const compiledArtifactsSource =
    input.agent?.source ??
    (await materializeCompiledArtifactsSource(input.compiledArtifactsSource));
  const agent = input.agent ?? (await resolveSessionAgentFromSource({ compiledArtifactsSource }));
  return await invokeToolRuntimeFromAgent({
    agent,
    callbackBaseUrl: input.callbackBaseUrl,
    compiledArtifactsSource,
  });
}
