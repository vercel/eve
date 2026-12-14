import { callGitHubApi, GitHubApiError, type GitHubApiRequest } from "#channels/github/api.js";
import { createLogger } from "#context/logging.js";
import type { JsonObject } from "#shared/json.js";
import { z } from "zod";

const log = createLogger("github.subscriptions");

const statusPullInputSchema = z.object({
  repository: z
    .string()
    .regex(/^[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/u)
    .refine((repository) => ![".", ".."].includes(repository.slice(repository.indexOf("/") + 1))),
  payload: z.object({
    sha: z.string().regex(/^[A-Fa-f0-9]{40}$/u),
    installation: z.object({ id: z.number().positive() }).optional(),
    branches: z
      .array(
        z.object({ name: z.string().min(1), commit: z.object({ sha: z.string().nullable() }) }),
      )
      .max(10)
      .catch([]),
    repository: z.object({ default_branch: z.string().optional() }).optional(),
  }),
});

const statusPullSchema = z.object({
  number: z.number().int().positive(),
  state: z.string(),
  base: z.object({ repo: z.object({ full_name: z.string() }) }),
  head: z.object({ sha: z.string() }),
});

export interface StatusPullLookup {
  readonly numbers: number[];
  readonly error?: unknown;
}

export async function statusPullNumbers(
  input: Pick<GitHubApiRequest, "api" | "credentials">,
  data: JsonObject,
): Promise<StatusPullLookup> {
  const parsedInput = statusPullInputSchema.safeParse(data);
  if (!parsedInput.success) return { numbers: [] };

  const { repository, payload } = parsedInput.data;
  const owner = repository.slice(0, repository.indexOf("/"));
  const numbers = new Set<number>();
  const list = async (path: string) => {
    const response = await callGitHubApi<unknown>({
      api: input.api,
      credentials: input.credentials,
      installationId: payload.installation?.id,
      method: "GET",
      path,
    });
    const pulls = z.array(statusPullSchema).max(100).parse(response.body);
    for (const pull of pulls) {
      if (
        pull.state === "open" &&
        pull.base.repo.full_name.toLowerCase() === repository.toLowerCase() &&
        pull.head.sha === payload.sha
      ) {
        numbers.add(pull.number);
      }
    }
    return pulls.length;
  };
  const onDefaultBranch = payload.branches.some(
    (branch) => branch.name === payload.repository?.default_branch,
  );
  const headBranches = onDefaultBranch
    ? payload.branches.filter((branch) => branch.commit.sha === payload.sha)
    : [];

  try {
    for (let page = 1; page <= 5; page += 1) {
      const count = await list(
        `/repos/${repository}/commits/${payload.sha}/pulls?per_page=100&page=${page}`,
      );
      if (count < 100) break;
    }
    for (const branch of headBranches) {
      await list(
        `/repos/${repository}/pulls?state=open&per_page=100&head=${encodeURIComponent(`${owner}:${branch.name}`)}`,
      );
    }
  } catch (error) {
    if (error instanceof GitHubApiError && (error.status === 403 || error.status === 404)) {
      log.warn(
        "GitHub status pull request lookup was denied; grant the App Pull requests: Read-only to scope statuses to pull requests",
        { path: error.path, status: error.status },
      );
      return { numbers: [...numbers] };
    }
    return { numbers: [...numbers], error };
  }

  return { numbers: [...numbers] };
}
