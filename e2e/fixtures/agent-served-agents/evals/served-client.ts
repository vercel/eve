import { Client } from "eve/client";
import type { EveEvalContext, EveEvalTargetHandle } from "eve/evals";

export function createClient(
  target: EveEvalTargetHandle,
  servedAgent?: string,
  version?: string,
): Client {
  const token = process.env.EVE_EVAL_OIDC_TOKEN?.trim();
  return new Client({
    auth: token ? { vercelOidc: { token } } : undefined,
    baseUrl: target.url,
    headers:
      servedAgent === undefined
        ? undefined
        : {
            "x-served-agent": servedAgent,
            ...(version !== undefined && { "x-served-version": version }),
          },
    redirect: "manual",
  });
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

export function skipUnlessDeployed(t: EveEvalContext): void {
  const { hostname } = new URL(t.target.url);
  if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]") {
    t.skip("Serving another agent needs a deployed target; the local dev host runs in process.");
  }
}
