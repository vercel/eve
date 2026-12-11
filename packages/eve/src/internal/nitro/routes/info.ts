import type { AgentInfoResult } from "#client/agent-info-schema.js";
import type { ChatGptAuthState } from "#models/openai/chatgpt/token-broker.js";
import { isEveDevEnvironment } from "#internal/application/dev-environment.js";
import { getVercelOidcToken } from "#compiled/@vercel/oidc/index.js";
import {
  hasEnvValue,
  resolveModelEndpointStatus,
  type GatewayCredentialPresence,
} from "#internal/resolve-model-endpoint-status.js";
import {
  resolveNitroCompiledArtifactsSource,
  type NitroArtifactsConfig,
} from "#internal/nitro/routes/runtime-artifacts.js";
import { readBundledCompiledArtifacts } from "#runtime/loaders/bundled-artifacts.js";
import type { ModelRouting } from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { isChatGptModelRouting } from "#shared/chatgpt-model.js";

function toChatGptEndpoint(state: ChatGptAuthState | undefined) {
  if (state === undefined) return undefined;
  const endpoint = { state: state.kind };
  if (state.kind === "ready" && state.accountLabel !== undefined) {
    return { ...endpoint, accountLabel: state.accountLabel };
  }
  return endpoint;
}

export async function createAgentInfoPayload(
  input: NitroArtifactsConfig,
): Promise<AgentInfoResult> {
  const compiledArtifactsSource = resolveNitroCompiledArtifactsSource(input);
  if (compiledArtifactsSource.kind === "bundled") {
    const bundled = readBundledCompiledArtifacts();
    if (bundled?.loadAgentInfo !== undefined) {
      const precomputed = await bundled.loadAgentInfo();
      const routing = precomputed.modelRouting;
      const model = precomputed.baseResponse.agent.model;
      if (routing === undefined || model.id === undefined) {
        return {
          ...precomputed.baseResponse,
          capabilities: { devRoutes: input.kind === "development" },
          mode: input.kind,
        };
      }
      const [gatewayCredentials, chatgptAuth] = await Promise.all([
        resolveGatewayCredentialPresence(routing),
        isChatGptModelRouting(routing) ? resolveChatGptAuthState() : Promise.resolve(undefined),
      ]);
      return {
        ...precomputed.baseResponse,
        agent: {
          ...precomputed.baseResponse.agent,
          model: {
            ...model,
            endpoint: resolveModelEndpointStatus(
              routing,
              gatewayCredentials,
              toChatGptEndpoint(chatgptAuth),
            ),
          },
        },
        capabilities: { devRoutes: input.kind === "development" },
        mode: input.kind,
      };
    }
  }

  const [{ loadAgentInfoData }, { buildAgentInfoResponse }] = await Promise.all([
    import("#internal/nitro/routes/agent-info/load-agent-info-data.js"),
    import("#internal/nitro/routes/agent-info/build-agent-info-response.js"),
  ]);
  const data = await loadAgentInfoData({
    compiledArtifactsSource,
  });

  const rootConfig = data.graph.root.agent.config;
  const routing =
    rootConfig?.dynamicModel === undefined
      ? (data.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]?.modelRouting ??
        rootConfig?.modelRouting)
      : undefined;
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
  const { developmentModelBrokerAvailable, readDevelopmentModelCredential } =
    await import("#models/auth/development-broker-client.js");
  if (!developmentModelBrokerAvailable()) {
    const { getDefaultCodexTokenBroker } = await import("#models/openai/chatgpt/token-broker.js");
    return getDefaultCodexTokenBroker().refreshState();
  }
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
      const [{ readDevelopmentModelCredential }, { resolveGatewayModelCredential }] =
        await Promise.all([
          import("#models/auth/development-broker-client.js"),
          import("#models/auth/gateway-credential.js"),
        ]);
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

export async function handleAgentInfoRequest(input: NitroArtifactsConfig): Promise<Response> {
  return new Response(JSON.stringify(await createAgentInfoPayload(input)), {
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    },
  });
}
