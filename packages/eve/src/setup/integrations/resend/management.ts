import { z } from "#compiled/zod/index.js";

const DomainsSchema = z.object({
  data: z.array(z.object({ name: z.string().min(1) })),
});

interface ResendManagementDeps {
  fetch: typeof fetch;
}

const defaultDeps: ResendManagementDeps = { fetch };

export async function listResendDomains(
  apiKey: string,
  signal?: AbortSignal,
  deps: ResendManagementDeps = defaultDeps,
): Promise<string[]> {
  const response = await deps.fetch("https://api.resend.com/domains", {
    headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
    signal,
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `Resend rejected the API key (${response.status}). Create a key with "Full access" at https://resend.com/api-keys; "Sending access" cannot manage webhooks.`,
    );
  }
  if (!response.ok) {
    throw new Error(`Resend could not list domains (${response.status}). Try again.`);
  }
  const result = DomainsSchema.safeParse(await response.json());
  if (!result.success) throw new Error("Resend returned invalid domain data.");
  return result.data.data.map((domain) => domain.name.toLowerCase());
}
