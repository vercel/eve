import { z } from "#compiled/zod/index.js";

const DOMAIN_PAGE_LIMIT = 100;
const MAX_DOMAIN_PAGES = 20;

const DomainItemSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  status: z.string().optional(),
  capabilities: z
    .object({
      receiving: z.string().optional(),
      sending: z.string().optional(),
    })
    .optional(),
});

const DomainsSchema = z.object({
  data: z.array(DomainItemSchema),
  has_more: z.boolean().optional(),
});

export interface ResendDomain {
  readonly name: string;
  readonly status?: string;
  readonly sending: boolean;
  readonly receiving: boolean;
}

interface ResendManagementDeps {
  fetch: typeof fetch;
}

const defaultDeps: ResendManagementDeps = { fetch };

export async function listResendDomains(
  apiKey: string,
  signal?: AbortSignal,
  deps: ResendManagementDeps = defaultDeps,
): Promise<ResendDomain[]> {
  const domains: ResendDomain[] = [];
  let after: string | undefined;

  for (let page = 0; page < MAX_DOMAIN_PAGES; page += 1) {
    const params = new URLSearchParams({ limit: String(DOMAIN_PAGE_LIMIT) });
    if (after !== undefined) params.set("after", after);
    const response = await deps.fetch(`https://api.resend.com/domains?${params.toString()}`, {
      headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
      signal,
    });
    if (!response.ok) {
      const errorBody = await response.json().catch(() => undefined);
      const message =
        typeof (errorBody as { message?: unknown } | undefined)?.message === "string"
          ? (errorBody as { message: string }).message
          : undefined;
      if (
        response.status === 401 ||
        response.status === 403 ||
        (response.status === 400 && message !== undefined && /api key/i.test(message))
      ) {
        throw new Error(
          `Resend rejected the API key (${response.status}${message ? `: ${message}` : ""}). Create a key with "Full access" at https://resend.com/api-keys; "Sending access" cannot manage webhooks.`,
        );
      }
      throw new Error(
        `Resend could not list domains (${response.status})${message ? `: ${message}` : ". Try again."}`,
      );
    }
    const result = DomainsSchema.safeParse(await response.json());
    if (!result.success) throw new Error("Resend returned invalid domain data.");

    for (const domain of result.data.data) {
      domains.push({
        name: domain.name.toLowerCase(),
        status: domain.status,
        sending: domain.capabilities?.sending !== "disabled",
        receiving: domain.capabilities?.receiving === "enabled",
      });
    }

    const lastId = result.data.data.at(-1)?.id;
    if (result.data.has_more !== true || lastId === undefined || lastId === after) break;
    after = lastId;
  }

  return domains;
}
