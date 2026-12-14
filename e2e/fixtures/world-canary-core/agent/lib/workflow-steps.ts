import { listSubscriptionKeyTokens } from "eve/experimental/workflow";

export async function computeDigestStep(service: string): Promise<string> {
  "use step";

  return `canary-digest:${service}`;
}

export async function postWorkflowCallbackStep(url: string, service: string): Promise<void> {
  "use step";

  const headers: Record<string, string> = { "content-type": "application/json" };
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  if (bypass) headers["x-vercel-protection-bypass"] = bypass;
  const response = await fetch(url, {
    body: JSON.stringify({ service }),
    headers,
    method: "POST",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 202 || (await response.text()) !== "callback accepted") {
    throw new Error(`Workflow callback returned an unexpected response (${response.status}).`);
  }
}

export async function stagePlanStep(service: string): Promise<{ staged: string }> {
  "use step";

  return { staged: service };
}

export async function revisePlanStep(request: string): Promise<string> {
  "use step";

  return `rev:${request}`;
}

export async function listKeyTokensStep(marker: string): Promise<{
  readonly matching: readonly string[];
  readonly total: number;
  readonly complete: boolean;
  readonly elapsedMs: number;
}> {
  "use step";

  const startedAt = Date.now();
  const deadline = new Promise<"timeout">((resolve) =>
    setTimeout(() => resolve("timeout"), 45_000),
  );
  const matching: string[] = [];
  let total = 0;
  const tokens = listSubscriptionKeyTokens();
  for (;;) {
    const next = await Promise.race([tokens.next(), deadline]);
    if (next === "timeout")
      return { matching, total, complete: false, elapsedMs: Date.now() - startedAt, debug: (globalThis as any).__keyListDebug } as never;
    if (next.done === true) break;
    total += 1;
    if (next.value.includes(marker)) matching.push(next.value);
  }
  return { matching, total, complete: true, elapsedMs: Date.now() - startedAt };
}
