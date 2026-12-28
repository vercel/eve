import { readEnv } from "#shared/node-runtime.js";

export function resolveServingCodeRevision(): string | undefined {
  const raw =
    readEnv("VERCEL_DEPLOYMENT_ID") ??
    readEnv("WORKFLOW_POSTGRES_DEPLOYMENT_ID") ??
    readEnv("WORKFLOW_DEPLOYMENT_ID");
  const trimmed = raw?.trim();
  return trimmed !== undefined && trimmed.length > 0 && trimmed !== "latest" ? trimmed : undefined;
}
