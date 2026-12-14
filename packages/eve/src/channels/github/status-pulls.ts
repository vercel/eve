import { callGitHubApi, type GitHubApiRequest } from "#channels/github/api.js";
import type { JsonObject } from "#shared/json.js";
import { z } from "zod";

const statusPullInputSchema = z.object({
  repository: z
    .string()
    .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u)
    .refine((repository) => ![".", ".."].includes(repository.slice(repository.indexOf("/") + 1))),
  payload: z.object({
    sha: z.string().regex(/^[A-Fa-f0-9]{40}$/u),
    installation: z.object({ id: z.number().positive() }).optional(),
  }),
});

const statusPullSchema = z.object({
  number: z.number().int().positive(),
  state: z.string(),
  base: z.object({ repo: z.object({ full_name: z.string() }) }),
  head: z.object({ sha: z.string() }),
});

export async function statusPullNumbers(
  input: Pick<GitHubApiRequest, "api" | "credentials">,
  data: JsonObject,
): Promise<number[]> {
  const parsedInput = statusPullInputSchema.safeParse(data);
  if (!parsedInput.success) return [];

  const { repository, payload } = parsedInput.data;
  const installationId = payload.installation?.id;
  const numbers = new Set<number>();

  for (let page = 1; page <= 5; page += 1) {
    const response = await callGitHubApi<unknown>({
      api: input.api,
      credentials: input.credentials,
      installationId,
      method: "GET",
      path: `/repos/${repository}/commits/${payload.sha}/pulls?per_page=100&page=${page}`,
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

    if (pulls.length < 100) break;
  }

  return [...numbers];
}
