import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { AI_GATEWAY_API_KEY_ENV_FILE, AI_GATEWAY_API_KEY_ENV_VAR } from "../ai-gateway-api-key.js";
import { readEnvValue } from "../append-env.js";
import {
  requireProjectPath,
  type AiGatewayEnvFile,
  type ResolvedAiGatewayCredentials,
  type SetupState,
} from "../state.js";
import type { SetupBox } from "../step.js";

const ENV_FILE_CANDIDATES = [
  AI_GATEWAY_API_KEY_ENV_FILE,
  ".env",
] as const satisfies readonly AiGatewayEnvFile[];

async function hasApiKeyInFile(filePath: string, key: string): Promise<boolean> {
  let contents: string;
  try {
    contents = await readFile(filePath, "utf8");
  } catch {
    return false;
  }
  const value = readEnvValue(contents, key);
  return value !== undefined && value.length > 0;
}

export async function findEnvFileWithKey(
  projectRoot: string,
  key: string,
): Promise<AiGatewayEnvFile | undefined> {
  for (const fileName of ENV_FILE_CANDIDATES) {
    if (await hasApiKeyInFile(join(projectRoot, fileName), key)) {
      return fileName;
    }
  }
  return undefined;
}

export async function detectAiGatewayResolution(
  projectRoot: string,
): Promise<ResolvedAiGatewayCredentials> {
  const envFile = await findEnvFileWithKey(projectRoot, AI_GATEWAY_API_KEY_ENV_VAR);
  if (envFile !== undefined) {
    return { kind: "api-key", envFile };
  }
  return { kind: "unresolved" };
}

export function detectAiGateway(): SetupBox<SetupState, null, ResolvedAiGatewayCredentials> {
  return {
    id: "detect-ai-gateway",

    shouldRun(state) {
      return state.projectPath.kind === "resolved";
    },

    async gather(): Promise<null> {
      return null;
    },

    async perform({ state }): Promise<ResolvedAiGatewayCredentials> {
      return detectAiGatewayResolution(requireProjectPath(state));
    },

    apply(state, payload) {
      return { ...state, aiGatewayCredentials: payload };
    },
  };
}
