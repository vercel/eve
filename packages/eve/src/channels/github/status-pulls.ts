import { callGitHubApi, GitHubApiError, type GitHubApiRequest } from "#channels/github/api.js";
import { GITHUB_WEBHOOK_SCOPES } from "#channels/github/webhook-scopes.js";
import { createLogger } from "#context/logging.js";
import type { ChannelOnEvent } from "#shared/channel-subscriptions.js";
import type { JsonObject } from "#shared/json.js";
import { z } from "zod";

const log = createLogger("github.subscriptions");

const statusSchema = z.object({
  repository: z
    .string()
    .regex(/^[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/u)
    .refine((repository) => ![".", ".."].includes(repository.slice(repository.indexOf("/") + 1))),
  payload: z.object({
    sha: z.string().regex(/^[A-Fa-f0-9]{40}$/u),
    installation: z.object({ id: z.number().positive() }).optional(),
  }),
});

const pullSchema = z.object({
  state: z.string(),
  base: z.object({ repo: z.object({ full_name: z.string() }) }),
  head: z.object({ sha: z.string() }),
});

type GitHubRequestOptions = Pick<GitHubApiRequest, "api" | "credentials">;

function isCommitHeadEvent(name: string): boolean {
  return (
    Object.hasOwn(GITHUB_WEBHOOK_SCOPES, name) &&
    "commitHead" in GITHUB_WEBHOOK_SCOPES[name as keyof typeof GITHUB_WEBHOOK_SCOPES]
  );
}

export function withoutPullRequestNumber(input: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(input).filter(([key]) => key !== "number"));
}

async function statusHeadsPullRequest(
  request: GitHubRequestOptions,
  data: JsonObject,
  number: number,
): Promise<boolean> {
  const parsed = statusSchema.safeParse(data);
  if (!parsed.success) return false;
  const { repository, payload } = parsed.data;
  try {
    const response = await callGitHubApi<unknown>({
      api: request.api,
      credentials: request.credentials,
      installationId: payload.installation?.id,
      method: "GET",
      path: `/repos/${repository}/pulls/${number}`,
    });
    const pull = pullSchema.parse(response.body);
    return (
      pull.state === "open" &&
      pull.base.repo.full_name.toLowerCase() === repository.toLowerCase() &&
      pull.head.sha === payload.sha
    );
  } catch (error) {
    if (!(error instanceof GitHubApiError) || (error.status !== 403 && error.status !== 404))
      throw error;
    log.warn(
      "GitHub pull request read failed for a PR-scoped status subscription; grant the App Pull requests: Read-only",
      { path: error.path, status: error.status },
    );
    return false;
  }
}

export function filterStatusByPullRequest(
  onEvent: ChannelOnEvent,
  request: GitHubRequestOptions,
): ChannelOnEvent {
  return async (input) => {
    const { number } = input.subscription.input;
    if (typeof number !== "number" || !isCommitHeadEvent(input.subscription.event))
      return onEvent(input);
    if (!(await statusHeadsPullRequest(request, input.event.data, number))) return null;
    return onEvent({
      ...input,
      event: { ...input.event, data: { ...input.event.data, numbers: [number] } },
    });
  };
}
