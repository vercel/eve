import { createHash } from "node:crypto";
import { createTwoFilesPatch } from "diff";
import { z } from "zod";
import type { IssueRepo } from "../../app/api/board/[[...path]]/channels.ts";
import { issueNumber, type IssueTurn } from "./issue-intake.ts";

export const proposal = z.object({
  base: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .describe("Full SHA before the change: default branch tip or existing PR head"),
  title: z
    .string()
    .trim()
    .min(5)
    .max(120)
    .regex(/^[^\r\n]+$/),
  body: z
    .string()
    .trim()
    .min(10)
    .max(4000)
    .describe("Public PR description or summary of the update"),
  files: z
    .array(z.object({ path: z.string().max(240), delete: z.boolean().optional() }))
    .min(1)
    .max(30),
});

type Message = {
  id: string;
  channel: string;
  revision: number;
  text: string;
  by: { principal: string; profile: string | null };
  origin?: { thread?: string | null; message?: string | null } | null;
};

export function publicationRequest(
  entry: IssueRepo,
  work: IssueTurn,
  principal: string,
  root: Message,
  replies: Message[],
) {
  if (entry.repo.toLowerCase() !== work.repo.toLowerCase() || root.channel !== entry.channel)
    return null;
  const issue = issueNumber(entry.repo, root.origin?.thread);
  if (issue && root.by.principal !== principal) return null;
  if (work.source === "report") {
    if (!issue || !entry.autofix || root.id !== work.message || root.revision !== 1) return null;
    return { issue, text: root.text, slackUser: null };
  }
  if (!entry.slack) return null;
  const message = [root, ...replies].findLast((item) =>
    item.origin?.thread?.startsWith(`slack:${entry.slack}:`),
  );
  const user = /^slack:user:([UW][A-Z0-9]+)$/.exec(message?.by.profile ?? "")?.[1];
  if (
    !user ||
    !message ||
    message.by.principal !== principal ||
    message.id !== work.message ||
    !message.origin?.message ||
    message.revision !== 1 ||
    message.channel !== entry.channel ||
    (!issue && root.origin?.thread !== message.origin.thread)
  )
    return null;
  return { issue, text: message.text, slackUser: user };
}

export async function workspaceMember(id: string, token: string, request = fetch) {
  const slack = async (path: string) => {
    const res = await request(`https://slack.com/api/${path}`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error("Slack membership unavailable");
    return res.json();
  };
  const [team, member] = await Promise.all([
    slack("auth.test"),
    slack(`users.info?user=${encodeURIComponent(id)}`),
  ]);
  const user = member.user;
  return (
    team.ok === true &&
    member.ok === true &&
    !!team.team_id &&
    user?.team_id === team.team_id &&
    user.id === id &&
    user.deleted === false &&
    user.is_bot === false &&
    user.is_restricted === false &&
    user.is_ultra_restricted === false &&
    !user.is_stranger &&
    !user.is_app_user
  );
}

export const branchFor = (thread: string) =>
  `factory/change-${createHash("sha256").update(thread).digest("hex").slice(0, 24)}`;

type Pull = {
  number: number;
  body: string | null;
  state: string;
  user: { login: string };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } };
};
type Entry = { path: string; mode: string; sha: string; size?: number };
type Change = { path: string; content: string | null };
type Publish = {
  repo: string;
  thread: string;
  issue: number | null;
  updateAllowed: boolean;
  github: <T>(path: string, body?: unknown) => Promise<T>;
  login: () => Promise<string | null>;
  read: (path: string) => Promise<Uint8Array | null>;
  review: (change: { title: string; body: string; diff: string }) => Promise<boolean>;
};

const sensitive =
  /(^|\/)(\.git[^/]*|\.npmrc|\.yarnrc[^/]*|\.husky|\.env[^/]*|\.pnpmfile\.cjs|package\.json|pnpm-workspace\.yaml|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|vercel\.(?:json|ts|mjs|cjs))(\/|$)/i;
const privateReference =
  /slack\.com\/(archives|files|client)\/|slack:user:|vercel:project:|board thread #/i;

export const MAX_FILE_BYTES = 200_000;
export const MAX_TOTAL_READ_BYTES = 1_000_000;

/** Reads a stream up to `maxBytes`, cancelling and rejecting before buffering unbounded data. */
export async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("Expected a small text file");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

// Never trust a sandbox's git diff. Compare the proposed bytes to GitHub's
// base on the host, then publish only those same in-memory bytes.
async function reviewedFiles(input: z.infer<typeof proposal>, deps: Publish, base: string) {
  const { tree } = await deps.github<{ tree: { sha: string } }>(
    `${base}/git/commits/${input.base}`,
  );
  const listing = await deps.github<{ tree: Entry[]; truncated: boolean }>(
    `${base}/git/trees/${tree.sha}?recursive=1`,
  );
  if (listing.truncated !== false) throw new Error("Incomplete base tree");
  const originals = new Map(listing.tree.map((file) => [file.path, file]));
  const paths = new Set(input.files.map((file) => file.path));
  if (paths.size !== input.files.length) throw new Error("Duplicate paths");
  const changes: Change[] = [];
  let diff = "";
  const max = MAX_FILE_BYTES;
  const decode = (bytes: Uint8Array) => {
    if (bytes.length > max || bytes.includes(0)) throw new Error("Expected a small text file");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  };
  for (const file of input.files) {
    const { path } = file;
    const parts = path.split("/");
    if (
      !/^[a-z0-9_@.()[\]/-]+$/i.test(path) ||
      sensitive.test(path) ||
      parts.some((p) => !p || p === "." || p === "..")
    )
      throw new Error("Unsupported or sensitive path");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (paths.has(parent) || (originals.has(parent) && originals.get(parent)?.mode !== "040000"))
        throw new Error("Invalid parent directory");
    }
    const original = originals.get(path);
    if (original && (original.mode !== "100644" || (original.size ?? Infinity) > max))
      throw new Error("Expected a small regular file");
    const blob = original
      ? await deps.github<{ content: string }>(`${base}/git/blobs/${original.sha}`)
      : null;
    const before = blob ? decode(Buffer.from(blob.content, "base64")) : "";
    const bytes = file.delete ? null : await deps.read(path);
    if (!file.delete && !bytes) throw new Error(`Missing file: ${path}`);
    const content = bytes ? decode(bytes) : null;
    if (before === (content ?? "")) throw new Error(`No changes: ${path}`);
    const patch = createTwoFilesPatch(
      `a/${path}`,
      `b/${path}`,
      before,
      content ?? "",
      undefined,
      undefined,
      { timeout: 1000 },
    );
    if (!patch) throw new Error("Patch too complex");
    diff += `${file.delete ? "Delete" : original ? "Edit" : "Add"} ${path}\n${patch}`;
    if (Buffer.byteLength(diff) > max) throw new Error("Patch too large");
    changes.push({ path, content });
  }
  if (
    privateReference.test(`${input.title}\n${input.body}\n${diff}`) ||
    !(await deps.review({ title: input.title, body: input.body, diff }))
  )
    throw new Error("Not approved for publication");
  return { changes, tree: tree.sha };
}

export async function publish(input: z.infer<typeof proposal>, deps: Publish) {
  const { repo, thread, issue, github } = deps;
  const base = `/repos/${repo}`;
  const branch = branchFor(thread);
  const { default_branch: main } = await github<{ default_branch: string }>(base);
  const open: Pull[] = [];
  for (let page = 1; ; page++) {
    if (page > 10) throw new Error("Too many open PRs to check for duplicates");
    const pulls = await github<Pull[]>(`${base}/pulls?state=open&per_page=100&page=${page}`);
    open.push(...pulls);
    if (pulls.length < 100) break;
  }
  const sameRepo = (name?: string | null) => name?.toLowerCase() === repo.toLowerCase();
  const matches = open.filter((pr) => pr.head.ref === branch && sameRepo(pr.head.repo?.full_name));
  const existing = matches[0];
  if (existing) {
    if (!deps.updateAllowed || matches.length !== 1 || existing.head.sha !== input.base)
      throw new Error(`Check the current head of PR #${existing.number}`);
  } else {
    if (issue) {
      const closing = new RegExp(
        `\\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\\s*:?\\s+#${issue}(?!\\d)`,
        "i",
      );
      const duplicate = open.find((pr) => closing.test(pr.body ?? ""));
      if (duplicate) throw new Error(`Already covered by PR #${duplicate.number}`);
      if (!closing.test(input.body)) input = { ...input, body: `${input.body}\n\nFixes #${issue}` };
    }
    const tip = await github<{ object: { sha: string } }>(
      `${base}/git/ref/heads/${encodeURIComponent(main)}`,
    );
    if (input.base !== tip.object.sha) throw new Error(`Refresh origin/${main} before publishing`);
  }
  const { changes, tree } = await reviewedFiles(input, deps, base);
  if (existing) {
    const pr = await github<Pull>(`${base}/pulls/${existing.number}`);
    const login = await deps.login();
    if (
      !login ||
      pr.user.login !== login ||
      pr.state !== "open" ||
      pr.base.ref !== main ||
      !sameRepo(pr.base.repo.full_name) ||
      !sameRepo(pr.head.repo?.full_name) ||
      pr.head.ref !== branch ||
      pr.head.sha !== input.base
    )
      throw new Error("Not the factory's current open PR");
    const result = await github<{
      errors?: unknown[];
      data?: { createCommitOnBranch?: { commit?: { oid: string } } };
    }>("/graphql", {
      query: `mutation Update($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }`,
      variables: {
        input: {
          branch: { repositoryNameWithOwner: repo, branchName: branch },
          expectedHeadOid: input.base,
          message: { headline: input.title },
          fileChanges: {
            additions: changes.flatMap(({ path, content }) =>
              content === null ? [] : [{ path, contents: Buffer.from(content).toString("base64") }],
            ),
            deletions: changes
              .filter((change) => change.content === null)
              .map(({ path }) => ({ path })),
          },
        },
      },
    });
    if (result.errors?.length || !result.data?.createCommitOnBranch?.commit?.oid)
      throw new Error("Update refused; check the current PR head");
    return `Updated https://github.com/${repo}/pull/${pr.number}`;
  }
  const built = await github<{ sha: string }>(`${base}/git/trees`, {
    base_tree: tree,
    tree: changes.map(({ path, content }) =>
      content === null
        ? { path, type: "blob", mode: "100644", sha: null }
        : { path, type: "blob", mode: "100644", content },
    ),
  });
  const commit = await github<{ sha: string }>(`${base}/git/commits`, {
    message: input.title,
    tree: built.sha,
    parents: [input.base],
  });
  await github(`${base}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
  const pr = await github<Pull>(`${base}/pulls`, {
    title: input.title,
    body: input.body,
    base: main,
    head: branch,
  });
  return `Opened https://github.com/${repo}/pull/${pr.number}`;
}
