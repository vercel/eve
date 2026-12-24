import { getVercelOidcToken } from "@vercel/oidc";

import { isEveDevEnvironment } from "#internal/application/dev-environment.js";
import { classifyModelRouting } from "#internal/classify-model-routing.js";
import { buildAgentInfoResponse } from "#internal/nitro/routes/agent-info/build-agent-info-response.js";
import { loadAgentInfoData } from "#internal/nitro/routes/agent-info/load-agent-info-data.js";
import {
  resolveNitroCompiledArtifactsSource,
  type NitroArtifactsConfig,
} from "#internal/nitro/routes/runtime-artifacts.js";
import {
  hasEnvValue,
  type GatewayCredentialPresence,
} from "#internal/resolve-model-endpoint-status.js";
import {
  developmentModelBrokerAvailable,
  readDevelopmentModelCredential,
} from "#models/auth/development-broker-client.js";
import { resolveGatewayModelCredential } from "#models/auth/gateway-credential.js";
import {
  getDefaultCodexTokenBroker,
  type ChatGptAuthState,
} from "#models/openai/chatgpt/token-broker.js";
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
  const isDynamicModel = isDynamicModelDefinition(rootConfig.model);
  const canClassifyModel =
    rootConfig.model !== undefined && typeof rootConfig.model !== "function" && !isDynamicModel;
  const routing = isDynamicModel
    ? undefined
    : (data.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]?.modelRouting ??
      (canClassifyModel
        ? classifyModelRouting(rootConfig.model as never, rootConfig.modelOptions?.providerOptions)
        : undefined));
  const baseOptions = {
    gatewayCredentials:
      routing === undefined
        ? { apiKey: false, oidc: false }
        : await resolveGatewayCredentialPresence(routing),
    mode: input.kind,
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
    return { accountLabel: credential?.accountLabel, kind: "ready" };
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
        account: credential.kind === "oauth",
        apiKey: credential.kind === "api-key",
        oidc: credential.kind === "oidc",
        team: credential.teamName,
      };
    } catch {
      return { apiKey: false, oidc: false };
    }
  }
  const apiKey = hasEnvValue(process.env.AI_GATEWAY_API_KEY);
  if (routing.kind === "external" || apiKey) return { apiKey, oidc: false };
  try {
    await getVercelOidcToken();
    return { apiKey: false, oidc: true };
  } catch {
    return { apiKey: false, oidc: false };
  }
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
