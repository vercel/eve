import {
  developmentModelBrokerAvailable,
  readDevelopmentModelCredential,
} from "#internal/model-auth/development-broker-client.js";
import type { ChatGptAuthState } from "#public/models/openai/chatgpt/token-broker.js";
import { isEveDevEnvironment } from "#internal/application/dev-environment.js";
import { resolveGatewayModelCredential } from "#internal/model-auth/gateway-credential.js";
import { getVercelOidcToken } from "#compiled/@vercel/oidc/index.js";
import { hasEnvValue } from "#internal/resolve-model-endpoint-status.js";
import { buildAgentInfoResponse } from "#internal/nitro/routes/agent-info/build-agent-info-response.js";
import { loadAgentInfoData } from "#internal/nitro/routes/agent-info/load-agent-info-data.js";
import type { GatewayCredentialPresence } from "#internal/resolve-model-endpoint-status.js";
import {
  resolveNitroCompiledArtifactsSource,
  type NitroArtifactsConfig,
} from "#internal/nitro/routes/runtime-artifacts.js";
import { getDefaultCodexTokenBroker } from "#public/models/openai/chatgpt/token-broker.js";
import type { ModelRouting } from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { isChatGptModelRouting } from "#shared/chatgpt-model.js";

export async function createAgentInfoPayload(input: NitroArtifactsConfig) {
  const data = await loadAgentInfoData({
    compiledArtifactsSource: resolveNitroCompiledArtifactsSource(input),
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

export async function handleAgentInfoRequest(input: NitroArtifactsConfig): Promise<Response> {
  return new Response(JSON.stringify(await createAgentInfoPayload(input)), {
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    },
  });
}
