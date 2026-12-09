import { createGateway, type LanguageModel } from "ai";
import { registerSemanticErrorRules } from "#execution/model-port/semantic-errors/index.js";
import { GATEWAY_RULES } from "#execution/model-port/semantic-errors/rules/gateway.js";
import { isEveDevEnvironment } from "#internal/application/dev-environment.js";
import { resolveModelApiKey } from "./api-key.js";
import {
  developmentModelBrokerAvailable,
  readDevelopmentModelCredential,
} from "./development-broker-client.js";
import { resolveGatewayModelCredential } from "./gateway-credential.js";
import { VERCEL_TEAM_HEADER } from "./vercel.js";
import { MODEL_CONNECTION_ENV } from "#shared/model-helper.js";

registerSemanticErrorRules(GATEWAY_RULES);

export { MODEL_CONNECTION_ENV } from "#shared/model-helper.js";
export { resolveModelApiKey } from "./api-key.js";

export function createDirectModelFetch(provider: "openai" | "anthropic"): typeof fetch {
  return async (url, init) => {
    const headers = new Headers(init?.headers);
    const credential = await readDevelopmentModelCredential(provider, undefined, init?.signal);
    const key = credential?.token ?? (await resolveModelApiKey(provider));
    headers.set(
      provider === "openai" ? "authorization" : "x-api-key",
      provider === "openai" ? `Bearer ${key}` : key,
    );
    return fetch(url, { ...init, headers });
  };
}

function createLocalGateway(): ReturnType<typeof createGateway> | undefined {
  if (!isEveDevEnvironment()) return undefined;
  if (Reflect.get(globalThis, "AI_SDK_DEFAULT_PROVIDER") != null) return undefined;
  const selected = process.env[MODEL_CONNECTION_ENV];
  if (
    !developmentModelBrokerAvailable() &&
    selected !== "vercel" &&
    selected !== "vercel-cli" &&
    selected !== "ai-gateway-key" &&
    selected !== "ai-gateway-project"
  )
    return undefined;
  const resolve = async (rejectedToken?: string, signal?: AbortSignal | null) =>
    (await readDevelopmentModelCredential("gateway", rejectedToken, signal)) ??
    (await resolveGatewayModelCredential(rejectedToken));
  return createGateway({
    apiKey: "eve-local-credential",
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      const authenticate = (credential: Awaited<ReturnType<typeof resolve>>) => {
        headers.set("authorization", `Bearer ${credential.token}`);
        headers.delete(VERCEL_TEAM_HEADER);
        if (credential.teamId) headers.set(VERCEL_TEAM_HEADER, credential.teamId);
      };
      const credential = await resolve(undefined, init?.signal);
      authenticate(credential);
      const response = await fetch(url, { ...init, headers });
      if (
        response.status !== 401 ||
        credential.kind !== "oauth" ||
        (init?.body !== undefined && init.body !== null && typeof init.body !== "string")
      )
        return response;
      await response.body?.cancel();
      authenticate(await resolve(credential.token, init?.signal));
      return fetch(url, { ...init, headers });
    },
  });
}

export function localGatewayModel(id: string): LanguageModel | undefined {
  return createLocalGateway()?.languageModel(id);
}

export function localGatewayDecisionModel(
  id: string,
): ReturnType<ReturnType<typeof createGateway>["decisionModel"]> | undefined {
  return createLocalGateway()?.decisionModel(id);
}
