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
}> {
  "use step";

  // The shared preview project holds tens of thousands of old hooks and Workflow lists them by token,
  // not by age, so scan until the hook this run just opened shows up.
  const matching: string[] = [];
  const tokens = listSubscriptionKeyTokens();
  const deadline = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 150000));
  for (;;) {
    const next = await Promise.race([tokens.next(), deadline]);
    if (next === "timeout")
      return {
        matching,
        debug: JSON.stringify((globalThis as any).__keyListDebug ?? null),
      } as never;
    if (next.done === true) break;
    if (next.value.includes(marker)) matching.push(next.value);
    if (matching.length > 0) break;
  }
  return { matching, debug: JSON.stringify((globalThis as any).__keyListDebug ?? null) } as never;
}
