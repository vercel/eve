import {
  getGitHubPullRequest,
  listGitHubCompareFiles,
  listGitHubPullRequestFiles,
  type GitHubApiOptions,
  type GitHubPullRequestFile,
} from "#public/channels/github/api.js";
import type { GitHubChannelCredentials } from "#public/channels/github/auth.js";

const MAX_FILES = 50;
const MAX_PATCH_BYTES = 20_000;
const PR_BODY_MAX_LENGTH = 4_000;

export const GITHUB_DEFAULT_EXCLUDED_DIFF_FILES: readonly string[] = [
  "**/pnpm-lock.yaml",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/yarn.lock",
  "**/bun.lockb",
  "**/Cargo.lock",
  "**/go.sum",
  "**/poetry.lock",
  "**/Pipfile.lock",
  "**/uv.lock",
  "**/composer.lock",
  "**/Gemfile.lock",
  "**/*.min.js",
  "**/*.min.css",
  "**/*.map",
  "**/*.snap",
];

/** Controls the pull-request diff injected into GitHub-triggered turns. */
export interface GitHubPullRequestContextConfig {
  /** Additional glob patterns excluded from the diff loaded into model context. */
  readonly excludedFiles?: readonly string[];
}

const nonEmpty = (v: string | null | undefined) =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
const indent = (text: string) =>
  text
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n");

export async function buildGitHubPullRequestContext(input: {
  readonly api?: GitHubApiOptions;
  readonly baseSha?: string | null;
  readonly config?: GitHubPullRequestContextConfig;
  readonly credentials?: GitHubChannelCredentials;
  readonly headSha?: string | null;
  readonly installationId?: number;
  readonly owner: string;
  readonly pullRequestNumber: number | null;
  readonly repo: string;
}): Promise<readonly string[] | undefined> {
  if (input.pullRequestNumber === null) return undefined;
  const fetched = await getGitHubPullRequest({
    api: input.api,
    credentials: input.credentials,
    installationId: input.installationId,
    owner: input.owner,
    pullRequestNumber: input.pullRequestNumber,
    repo: input.repo,
  });
  const baseSha = nonEmpty(input.baseSha) ?? nonEmpty(fetched.base.sha);
  const headSha = nonEmpty(input.headSha) ?? nonEmpty(fetched.head.sha);
  const files =
    nonEmpty(input.headSha) && headSha && baseSha
      ? (
          await listGitHubCompareFiles({
            api: input.api,
            baseSha,
            credentials: input.credentials,
            headSha,
            installationId: input.installationId,
            owner: input.owner,
            repo: input.repo,
          })
        ).slice(0, MAX_FILES)
      : await listGitHubPullRequestFiles({
          api: input.api,
          credentials: input.credentials,
          installationId: input.installationId,
          owner: input.owner,
          perPage: MAX_FILES,
          pullRequestNumber: input.pullRequestNumber,
          repo: input.repo,
        });

  const meta = [
    "<github_pull_request>",
    `number: ${fetched.number}`,
    `title: ${fetched.title}`,
    `state: ${fetched.state ?? "unknown"}`,
    `draft: ${fetched.draft ? "true" : "false"}`,
    ...(fetched.author?.login ? [`author: ${fetched.author.login}`] : []),
    ...(fetched.htmlUrl ? [`url: ${fetched.htmlUrl}`] : []),
    ...(fetched.base.ref ? [`base_ref: ${fetched.base.ref}`] : []),
    ...(baseSha ? [`base_sha: ${baseSha}`] : []),
    ...(fetched.head.ref ? [`head_ref: ${fetched.head.ref}`] : []),
    ...(headSha ? [`head_sha: ${headSha}`] : []),
    ...(fetched.mergeable != null ? [`mergeable: ${fetched.mergeable ? "true" : "false"}`] : []),
    ...(fetched.changedFiles !== undefined ? [`changed_files: ${fetched.changedFiles}`] : []),
    ...(fetched.additions !== undefined ? [`additions: ${fetched.additions}`] : []),
    ...(fetched.deletions !== undefined ? [`deletions: ${fetched.deletions}`] : []),
    ...(fetched.body
      ? [
          "",
          "body:",
          indent(
            fetched.body.length <= PR_BODY_MAX_LENGTH
              ? fetched.body
              : `${fetched.body.slice(0, PR_BODY_MAX_LENGTH)}\n[truncated]`,
          ),
        ]
      : []),
    "</github_pull_request>",
  ];

  const excluded = [...GITHUB_DEFAULT_EXCLUDED_DIFF_FILES, ...(input.config?.excludedFiles ?? [])];
  const fileLines = renderPullRequestFiles(files, excluded);
  return [
    [
      "GitHub pull request context for the current turn. ",
      "Use this as background for the user's GitHub comment.",
      "",
      [...meta, "", ...fileLines].join("\n"),
    ].join("\n"),
  ];
}

function renderPullRequestFiles(
  files: readonly GitHubPullRequestFile[],
  excludedPatterns: readonly string[],
): string[] {
  if (files.length === 0) {
    return ["<github_pull_request_files>", "none", "</github_pull_request_files>"];
  }
  const regexes = excludedPatterns.map(globToRegExp);
  const lines = ["<github_pull_request_files>"];
  let remaining = MAX_PATCH_BYTES;
  let truncated = false;
  for (const file of files) {
    const stats = [
      file.status ?? "modified",
      file.additions !== undefined ? `+${file.additions}` : undefined,
      file.deletions !== undefined ? `-${file.deletions}` : undefined,
    ].filter(Boolean);
    lines.push(`- ${file.filename} (${stats.join(", ")})`);
    if (regexes.some((re) => re.test(file.filename))) {
      lines.push("  patch omitted (excluded)");
      continue;
    }
    if (file.patch === undefined) continue;
    if (remaining <= 0) {
      truncated = true;
      continue;
    }
    const bytes = new TextEncoder().encode(file.patch);
    if (bytes.byteLength <= remaining) {
      lines.push("patch:", indent(file.patch));
      remaining -= bytes.byteLength;
    } else {
      lines.push(
        "patch:",
        indent(`${new TextDecoder().decode(bytes.slice(0, remaining))}\n[truncated]`),
      );
      remaining = 0;
      truncated = true;
    }
  }
  if (truncated) lines.push("", "patches_truncated: true", `max_patch_bytes: ${MAX_PATCH_BYTES}`);
  lines.push("</github_pull_request_files>");
  return lines;
}

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern.charAt(i);
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        source += ".*";
        i += pattern[i + 2] === "/" ? 2 : 1;
      } else {
        source += "[^/]*";
      }
    } else {
      source += "\\^$.|?+()[]{}".includes(c) ? `\\${c}` : c;
    }
  }
  return new RegExp(`^${source}$`, "u");
}
