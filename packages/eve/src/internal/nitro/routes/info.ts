import { join } from "node:path";

import {
  developmentModelBrokerAvailable,
  readDevelopmentModelCredential,
} from "#models/auth/development-broker-client.js";
import type { ChatGptAuthState } from "#models/openai/chatgpt/token-broker.js";
import { isEveDevEnvironment } from "#internal/application/dev-environment.js";
import { classifyModelRouting } from "#internal/classify-model-routing.js";
import { resolveGatewayModelCredential } from "#models/auth/gateway-credential.js";
import { getVercelOidcToken } from "#compiled/@vercel/oidc/index.js";
import {
  hasEnvValue,
  resolveModelEndpointStatus,
  type GatewayCredentialPresence,
} from "#internal/resolve-model-endpoint-status.js";
import { buildAgentInfoResponse } from "#internal/nitro/routes/agent-info/build-agent-info-response.js";
import { loadAgentInfoData } from "#internal/nitro/routes/agent-info/load-agent-info-data.js";
import {
  resolveNitroCompiledArtifactsSource,
  type NitroArtifactsConfig,
} from "#internal/nitro/routes/runtime-artifacts.js";
import { getDefaultCodexTokenBroker } from "#models/openai/chatgpt/token-broker.js";
import type { AgentInfoResult } from "#client/agent-info-types.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { isDynamicModelDefinition, type ModelRouting } from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { isChatGptModelRouting } from "#shared/chatgpt-model.js";

export async function createAgentInfoPayload(
  input: NitroArtifactsConfig,
  compiledArtifactsSource: RuntimeCompiledArtifactsSource = resolveNitroCompiledArtifactsSource(
    input,
  ),
) {
  const data = await loadAgentInfoData({ compiledArtifactsSource });

  const rootConfig = data.agentConfig;
  const routing = isDynamicModelDefinition(rootConfig.model)
    ? undefined
    : (data.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]?.modelRouting ??
      classifyModelRouting(rootConfig.model as never, rootConfig.modelOptions?.providerOptions));
  const baseOptions = {
    mode: input.kind,
    gatewayCredentials:
      routing === undefined
        ? { apiKey: false, oidc: false }
        : await resolveGatewayCredentialPresence(routing),
  };
  return buildAgentInfoResponse(
    data,
    isChatGptModelRouting(routing)
      ? { ...baseOptions, chatgptAuth: await resolveChatGptAuthState() }
      : baseOptions,
  );
}

async function resolveChatGptAuthState(): Promise<ChatGptAuthState> {
  if (!developmentModelBrokerAvailable()) return getDefaultCodexTokenBroker().refreshState();
  try {
    const credential = await readDevelopmentModelCredential("chatgpt");
    return { kind: "ready", accountLabel: credential?.accountLabel };
  } catch {
    return { kind: "signed-out" };
  }
}

async function resolveGatewayCredentialPresence(
  routing: ModelRouting,
): Promise<GatewayCredentialPresence> {
  if (routing.kind === "gateway" && isEveDevEnvironment()) {
    try {
      const credential =
        (await readDevelopmentModelCredential("gateway")) ??
        (await resolveGatewayModelCredential());
      return {
        apiKey: credential.kind === "api-key",
        oidc: credential.kind === "oidc",
        account: credential.kind === "oauth",
        team: credential.teamName,
      };
    } catch {
      return { apiKey: false, oidc: false };
    }
  }
  const apiKey = hasEnvValue(process.env.AI_GATEWAY_API_KEY);

  if (routing.kind === "external" || apiKey) {
    return { apiKey, oidc: false };
  }

  try {
    await getVercelOidcToken();
    return { apiKey: false, oidc: true };
  } catch {
    return { apiKey: false, oidc: false };
  }
}

export async function createConfigAgentInfoPayload(input: {
  readonly agent: SessionAgent;
  readonly agentRoot?: string;
  readonly appRoot: string;
  readonly mode: "development" | "production";
}): Promise<AgentInfoResult> {
  const { agent, appRoot, mode } = input;
  const agentRoot = input.agentRoot ?? join(appRoot, "agent");
  const cfg = agent.config;
  const agentName = agent.name ?? agent.id;
  const owner = { kind: "application" as const };
  const configSource = {
    binding: {
      backing: {
        externalDependencies: [],
        kind: "filesystem" as const,
        sourcePath: join(agentRoot, "agent.ts"),
      },
      logicalPath: "agent.ts",
      owner,
    },
    logicalPath: "agent.ts",
    owner,
    sourceId: `config:${agent.id}:agent`,
    sourceKind: "module" as const,
  };
  const isDynamicModel = cfg?.model !== undefined && isDynamicModelDefinition(cfg.model);
  let modelInfo: AgentInfoResult["agent"]["model"];
  if (isDynamicModel) {
    modelInfo = {
      routing: {
        kind: "dynamic",
        resolver: {
          logicalPath: "agent.ts",
          owner,
          slug: "model",
          sourceId: `config:${agent.id}:model`,
          sourceKind: "module",
        },
      },
      source: configSource,
    };
  } else {
    const modelId =
      typeof cfg?.model === "string"
        ? cfg.model
        : typeof cfg?.model === "object" && cfg.model !== null && "id" in cfg.model
          ? String((cfg.model as { readonly id: unknown }).id)
          : typeof cfg?.model === "object" && cfg.model !== null && "modelId" in cfg.model
            ? String((cfg.model as { readonly modelId: unknown }).modelId)
            : "custom-model";
    const routing =
      cfg?.model !== undefined
        ? classifyModelRouting(cfg.model as never, cfg.modelOptions?.providerOptions)
        : ({ kind: "gateway", target: modelId.split("/")[0] ?? modelId } as const);
    const gatewayCredentials = await resolveGatewayCredentialPresence(routing);
    const chatgptAuth = isChatGptModelRouting(routing)
      ? await resolveChatGptAuthState()
      : undefined;
    const chatgptEndpoint =
      chatgptAuth === undefined
        ? undefined
        : {
            kind: "chatgpt" as const,
            state: chatgptAuth.kind,
            ...(chatgptAuth.kind === "ready" &&
              chatgptAuth.accountLabel !== undefined && { accountLabel: chatgptAuth.accountLabel }),
          };
    const endpoint = resolveModelEndpointStatus(routing, gatewayCredentials, chatgptEndpoint);
    modelInfo = {
      ...(cfg?.modelContextWindowTokens !== undefined && {
        contextWindowTokens: cfg.modelContextWindowTokens,
      }),
      endpoint,
      id: modelId,
      ...(cfg?.reasoning !== undefined && { reasoning: cfg.reasoning }),
      routing,
      source: configSource,
    };
  }
  const channels = agent.channels?.() ?? [];
  const connections = agent.connections?.() ?? [];
  return {
    agent: {
      agentRoot,
      appRoot,
      config: configSource,
      ...(cfg?.description !== undefined && { description: cfg.description }),
      model: modelInfo,
      name: agentName,
      nodeId: agent.nodeId ?? ROOT_COMPILED_AGENT_NODE_ID,
    },
    capabilities: { devRoutes: mode === "development" },
    channels: {
      routes: channels.map((channel) => ({
        binding: { ...configSource.binding, logicalPath: channel.logicalPath },
        logicalPath: channel.logicalPath,
        method: channel.method,
        name: channel.name,
        owner,
        sourceId: channel.sourceId,
        sourceKind: "module" as const,
        urlPath: channel.urlPath,
      })),
      shadowed: [],
    },
    composition: { disabled: [], shadowed: [] },
    connections: connections.map((connection) => ({
      binding: { ...configSource.binding, logicalPath: connection.logicalPath },
      connectionName: connection.connectionName,
      description: connection.description ?? "",
      hasApproval: connection.approval !== undefined,
      hasAuthorization: connection.authorization !== undefined,
      hasHeaders: connection.headers !== undefined,
      hasStaticTools: false,
      logicalPath: connection.logicalPath,
      name: connection.connectionName,
      owner,
      protocol: "mcp" as const,
      sourceId: connection.sourceId,
      sourceKind: "module" as const,
      transport: "mcp" as const,
      url: connection.url,
    })),
    diagnostics: { discoveryErrors: 0, discoveryWarnings: 0 },
    hooks: [],
    instructions: { dynamic: [], static: [] },
    kernelEffects: [],
    kind: "eve-agent-info",
    memories: [],
    mode,
    remoteAgents: { entries: [], total: 0 },
    sandbox: {
      binding: { ...configSource.binding, logicalPath: "sandbox.ts" },
      logicalPath: "sandbox.ts",
      owner,
      revisionHash: "",
      sourceId: `config:${agent.id}:sandbox`,
      sourceKind: "module" as const,
    },
    schedules: [],
    skills: { dynamic: [], static: [] },
    subagents: { local: [], total: 0 },
    tools: { dynamic: [], static: [] },
    version: 5,
    workspace: { resourceRoot: null, rootEntries: cfg?.workspaceSpec?.rootEntries ?? [] },
  } as AgentInfoResult;
}

export async function handleAgentInfoRequest(
  input: NitroArtifactsConfig,
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): Promise<Response> {
  return new Response(
    JSON.stringify(await createAgentInfoPayload(input, compiledArtifactsSource)),
    {
      headers: {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
      },
    },
  );
}
