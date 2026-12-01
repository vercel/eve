import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { AI_GATEWAY_API_KEY_ENV_FILE, AI_GATEWAY_API_KEY_ENV_VAR } from "../ai-gateway-api-key.js";
import {
  requireProjectPath,
  type AiGatewayEnvFile,
  type ResolvedAiGatewayCredentials,
  type SetupState,
} from "../state.js";
import type { SetupBox } from "../step.js";
import { defineStep } from "./step-recipe.js";

const ENV_FILE_CANDIDATES = [
  AI_GATEWAY_API_KEY_ENV_FILE,
  ".env",
] as const satisfies readonly AiGatewayEnvFile[];

function envValue(line: string, key: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith(`${key}=`)) return undefined;
  const raw = trimmed.slice(key.length + 1);
  if (raw.length === 0) return undefined;
  const unquoted =
    raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  return unquoted.length === 0 ? undefined : unquoted;
}

async function readTextFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

export async function findEnvFileWithKey(
  projectRoot: string,
  key: string,
): Promise<AiGatewayEnvFile | undefined> {
  for (const fileName of ENV_FILE_CANDIDATES) {
    const contents = await readTextFile(join(projectRoot, fileName));
    const found = contents?.split("\n").some((line) => envValue(line, key) !== undefined);
    if (found) return fileName;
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
  return defineStep<SetupState, ResolvedAiGatewayCredentials>({
    id: "detect-ai-gateway",
    when: (state) => state.projectPath.kind === "resolved",
    run: ({ state }) => detectAiGatewayResolution(requireProjectPath(state)),
    writes: (payload) => ({ aiGatewayCredentials: payload }),
  });
}
