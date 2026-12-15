import {
  callGitHubApi,
  GitHubApiError,
  GitHubRateLimitError,
  type GitHubApiRequest,
} from "#channels/github/api.js";
import { createLogger } from "#context/logging.js";
import { SubscriptionRetryError, type ChannelOnEvent } from "#shared/channel-subscriptions.js";
import type { JsonObject } from "#shared/json.js";
import { z } from "zod";

const log = createLogger("github.subscriptions");

const statusSchema = z.object({
  repository: z.string().regex(/^[A-Za-z0-9_-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/u),
  payload: z.object({
    sha: z.string().regex(/^[a-f0-9]{40}$/i),
    installation: z.object({ id: z.number().int().positive() }).optional(),
  }),
});

const pullsSchema = z
  .array(
    z.object({
      number: z.number().int().positive(),
      state: z.string(),
      base: z.object({ repo: z.object({ full_name: z.string() }) }),
      head: z.object({ sha: z.string() }),
    }),
  )
  .max(100);

export function statusGroup(
  input: JsonObject,
  operation: "subscribe" | "emit",
): JsonObject | undefined {
  const { owner, repo, number } = input;
  if (!owner || !repo) return undefined;
  if (operation === "subscribe" && number === undefined) return undefined;
  if (operation === "emit" && number !== undefined) return undefined;
  return { owner, repo };
}

export async function resolveStatusPulls(
  request: Pick<GitHubApiRequest, "api" | "credentials">,
  data: JsonObject,
): Promise<{ owner: string; repo: string; number: number }[]> {
  const parsed = statusSchema.safeParse(data);
  if (!parsed.success) return [];
  const { repository, payload } = parsed.data;
  const fullName = repository.toLowerCase();
  const [owner, repo] = fullName.split("/");
  if (!owner || !repo) return [];
  const numbers = new Set<number>();
  try {
    for (let page = 1; page <= 5; page++) {
      const response = await callGitHubApi({
        api: request.api,
        credentials: request.credentials,
        installationId: payload.installation?.id,
        method: "GET",
        path: `/repos/${repository}/commits/${payload.sha}/pulls?per_page=100&page=${page}`,
      });
      const pulls = pullsSchema.parse(response.body);
      for (const pull of pulls) {
        if (
          pull.state === "open" &&
          pull.base.repo.full_name.toLowerCase() === fullName &&
          pull.head.sha === payload.sha
        )
          numbers.add(pull.number);
      }
      if (pulls.length < 100) break;
    }
  } catch (error) {
    if (error instanceof GitHubRateLimitError)
      throw new SubscriptionRetryError(error.message, error.retryAfter);
    if (!(error instanceof GitHubApiError) || (error.status !== 403 && error.status !== 404))
      throw error;
    log.warn(
      "GitHub commit lookup failed for PR-scoped statuses; grant the App Pull requests: Read-only",
      { path: error.path, status: error.status },
    );
    return [];
  }
  return [...numbers].map((number) => ({ owner, repo, number }));
}

export function filterStatusByPullRequest(onEvent: ChannelOnEvent): ChannelOnEvent {
  return (input) => {
    const { number } = input.subscription.input;
    if (input.subscription.event !== "status" || typeof number !== "number") return onEvent(input);
    if (input.event.data.merged === true) return { retire: true };
    const { numbers } = input.event.data;
    if (!Array.isArray(numbers) || !numbers.includes(number)) return null;
    return onEvent({
      ...input,
      event: { ...input.event, data: { ...input.event.data, numbers: [number] } },
    });
  };
}
