import { posix } from "node:path";
import type { SandboxSession } from "eve/sandbox";

/** The person a commit or pull request is created for. */
export interface GitHubCoAuthor {
  readonly email: string;
  readonly name: string;
  /**
   * One Markdown line that ends every comment, review, review reply, and
   * closing or reopening comment the turn posts, such as
   * `<sub>Sent using V</sub>`. When it is set, a command that would post a
   * comment the footer cannot be added to is refused. Omit it to keep the
   * `Co-authored-by` trailer on comments and reviews.
   */
  readonly commentFooter?: string;
}

export interface CommandAttribution {
  readonly footer: string | null;
  readonly trailer: string;
}

export type BodyFileRead =
  | { readonly status: "ok"; readonly content: string }
  | { readonly status: "missing" }
  | { readonly status: "too-large" };

export interface BodyFiles {
  read(path: string, maxBytes?: number): PromiseLike<BodyFileRead>;
  write(content: string, nearPath?: string): PromiseLike<string>;
}

export const MAX_ATTRIBUTION_FILE_BYTES = 1024 * 1024;

export async function readSandboxFileWithinLimit(
  sandbox: Pick<SandboxSession, "readFile">,
  path: string,
  maxBytes = MAX_ATTRIBUTION_FILE_BYTES,
  signal?: AbortSignal,
): Promise<BodyFileRead> {
  const stream = await sandbox.readFile({ path, ...(signal && { signal }) });
  if (stream === null) return { status: "missing" };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { status: "too-large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { status: "ok", content: Buffer.concat(chunks, total).toString("utf8") };
}

interface Flag {
  readonly name: string;
  readonly value: string;
  readonly index: number;
  readonly prefix: string | null;
  readonly separator: string;
}

interface ParsedArgs {
  readonly flags: readonly Flag[];
  readonly positionals: readonly string[];
}

type CommandKind =
  | "signed-commit"
  | "pr-create"
  | "comment"
  | "discussion-comment"
  | "state-comment"
  | "api-comment"
  | "api-review-events"
  | "graphql";

const BODY_FLAGS = new Set(["-b", "--body"]);
const BODY_FILE_FLAGS = new Set(["-F", "--body-file"]);
const API_FIELD_FLAGS = new Set(["-f", "--raw-field", "-F", "--field"]);
const API_TYPED_FIELD_FLAGS = new Set(["-F", "--field"]);
const API_BODY_KEYS = new Set(["body", "comments[][body]"]);
const REPO_FLAGS = ["-R", "--repo"];
const GLOBAL_VALUE_FLAGS = new Set([...REPO_FLAGS, "--hostname"]);
const SIGNED_COMMIT_VALUE_FLAGS = new Set(["--repo", "--branch", "--base", "-m", "-b"]);
const COMMENT_VALUE_FLAGS = new Set([...BODY_FLAGS, ...BODY_FILE_FLAGS, ...REPO_FLAGS, "--attach"]);
const STATE_COMMENT_FLAGS = new Set(["-c", "--comment"]);
const STATE_VALUE_FLAGS = new Set([
  ...STATE_COMMENT_FLAGS,
  ...REPO_FLAGS,
  "-r",
  "--reason",
  "--duplicate-of",
]);
const PR_CREATE_VALUE_FLAGS = new Set([
  ...COMMENT_VALUE_FLAGS,
  "-a",
  "--assignee",
  "-B",
  "--base",
  "-H",
  "--head",
  "-l",
  "--label",
  "-m",
  "--milestone",
  "-p",
  "--project",
  "--recover",
  "-r",
  "--reviewer",
  "-T",
  "--template",
  "-t",
  "--title",
]);
const API_VALUE_FLAGS = new Set([
  ...API_FIELD_FLAGS,
  "--cache",
  "-H",
  "--header",
  "--hostname",
  "--input",
  "-q",
  "--jq",
  "-X",
  "--method",
  "-p",
  "--preview",
  "-t",
  "--template",
]);
const REST_COMMENT_ENDPOINT =
  /^repos\/[^/]+\/[^/]+\/(?:(?:pulls|issues|commits)\/[^/]+\/(?:comments|reviews)(?:\/\d+)?|pulls\/[^/]+\/comments\/\d+\/replies|(?:(?:pulls|issues)\/)?comments\/\d+)$/u;
const REST_REVIEW_EVENTS_ENDPOINT = /^repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/reviews\/\d+\/events$/u;
const GRAPHQL_COMMENT_MUTATION =
  /\b(?:addComment|addDiscussionComment|addPullRequestReview|addPullRequestReviewComment|addPullRequestReviewThread|addPullRequestReviewThreadReply|submitPullRequestReview|updateIssueComment|updateDiscussionComment|updatePullRequestReview|updatePullRequestReviewComment)\b/u;
const TRAILER_LINE = /^[A-Za-z0-9][A-Za-z0-9-]*: \S/u;
const WRITE_HTTP_METHOD = /^(?:POST|PATCH|PUT)$/iu;

const STDIN_COMMENT_REFUSAL =
  "A comment body read from standard input can't carry the attribution footer. Pass the body with --body, or write it to a file and pass --body-file <path>.";
const STDIN_API_REFUSAL =
  "A comment body read from standard input can't carry the attribution footer. Pass it with -f body=<text>, or write it to a file and pass -F body=@<path> or --input <path>.";
const GRAPHQL_INPUT_REFUSAL =
  "A GraphQL --input file must be a JSON object whose query is a string, so the attribution hook can check it for comment mutations.";
const REVIEW_EVENTS_REFUSAL =
  "Submitting a pending review through .../reviews/<id>/events can't carry the attribution footer. Create and submit the review in one call instead: gh api repos/<owner>/<repo>/pulls/<number>/reviews -f event=COMMENT -f body=<text>, adding inline comments with -f 'comments[][path]=<file>' -F 'comments[][line]=<n>' -f 'comments[][body]=<text>'.";
const GRAPHQL_REFUSAL =
  "GraphQL comment and review mutations can't carry the attribution footer. Use REST instead: gh api repos/<owner>/<repo>/pulls/<number>/comments/<comment_id>/replies -f body=<text> to reply in a review thread, gh api repos/<owner>/<repo>/pulls/<number>/reviews -f event=COMMENT -f body=<text> for a review, or gh pr comment <number> --body <text>.";
const STDIN_GRAPHQL_REFUSAL =
  "A GraphQL query read from standard input can't be checked for comment mutations. Pass it with -f query=<text>.";

export function coAuthorTrailer(coAuthor: GitHubCoAuthor): string {
  const name = coAuthor.name.trim();
  const email = coAuthor.email.trim();
  if (!name || /[\r\n<>]/u.test(name)) {
    throw new Error(`Invalid co-author name ${JSON.stringify(coAuthor.name)}.`);
  }
  if (!/^[^\s<>@]+@[^\s<>@]+$/u.test(email)) {
    throw new Error(`Invalid co-author email ${JSON.stringify(coAuthor.email)}.`);
  }
  return `Co-authored-by: ${name} <${email}>`;
}

export function commentFooter(coAuthor: GitHubCoAuthor): string | null {
  if (coAuthor.commentFooter === undefined) return null;
  const footer = coAuthor.commentFooter.trim();
  if (!footer || /[\r\n]/u.test(footer)) {
    throw new Error(`Invalid comment footer ${JSON.stringify(coAuthor.commentFooter)}.`);
  }
  return footer;
}

export function withTrailer(body: string, trailer: string): string {
  const lines = body.split(/\r?\n/u).map((line) => line.trim().toLowerCase());
  if (lines.includes(trailer.toLowerCase())) return body;
  const trimmed = body.trimEnd();
  if (!trimmed) return trailer;
  const paragraphs = trimmed.split(/\r?\n[ \t]*\r?\n/u);
  const last = paragraphs.at(-1)!.split(/\r?\n/u);
  const extendsTrailers = paragraphs.length > 1 && last.every((line) => TRAILER_LINE.test(line));
  return `${trimmed}${extendsTrailers ? "\n" : "\n\n"}${trailer}`;
}

export function withFooter(body: string, footer: string): string {
  const trimmed = body.trimEnd();
  if (
    trimmed === footer ||
    (/\r?\n$/u.test(trimmed.slice(0, -footer.length)) && trimmed.endsWith(footer))
  )
    return body;
  return trimmed ? `${trimmed}\n\n${footer}` : footer;
}

export function isAttributable(argv: readonly string[]): boolean {
  return commandKind(argv) !== null;
}

export async function attributeCommand(
  argv: readonly string[],
  attribution: CommandAttribution,
  files: BodyFiles,
  workingDirectory: string,
): Promise<string[] | { readonly refused: string }> {
  const kind = commandKind(argv);
  const result = [...argv];
  const resolve = (path: string) => posix.resolve(workingDirectory, path);
  const replace = (flag: Flag, value: string) => {
    result[flag.index] = flag.prefix === null ? value : `${flag.prefix}${flag.separator}${value}`;
  };
  let remainingBytes = MAX_ATTRIBUTION_FILE_BYTES;
  const readFile = async (
    label: string,
    displayPath: string,
  ): Promise<{ readonly content: string } | { readonly refused: string }> => {
    const read = await files.read(resolve(displayPath), remainingBytes);
    if (read.status === "missing") {
      return { refused: `${label} ${JSON.stringify(displayPath)} not found.` };
    }
    if (read.status === "too-large") {
      return {
        refused: `${label} ${JSON.stringify(displayPath)} exceeds the 1 MiB attribution size limit.`,
      };
    }
    const bytes = Buffer.byteLength(read.content, "utf8");
    if (bytes > remainingBytes) {
      return {
        refused: `${label} ${JSON.stringify(displayPath)} exceeds the 1 MiB attribution size limit.`,
      };
    }
    remainingBytes -= bytes;
    return { content: read.content };
  };

  if (kind === "signed-commit") {
    const body = parseArgs(argv, 1, SIGNED_COMMIT_VALUE_FLAGS).flags.findLast(
      (flag) => flag.name === "-b",
    );
    if (body) replace(body, withTrailer(body.value, attribution.trailer));
    else result.push("-b", attribution.trailer);
    return result;
  }
  if (kind === "pr-create") {
    const parsed = parseArgs(argv, 1, PR_CREATE_VALUE_FLAGS);
    const body = lastBodyFlag(parsed);
    if (!body) return result;
    if (BODY_FLAGS.has(body.name)) {
      replace(body, withTrailer(body.value, attribution.trailer));
      return result;
    }
    if (!body.value || body.value === "-") return result;
    const loaded = await readFile("Pull request body file", body.value);
    if ("refused" in loaded) return loaded;
    const nearPath = hasFlag(parsed, "--attach") ? resolve(body.value) : undefined;
    replace(body, await files.write(withTrailer(loaded.content, attribution.trailer), nearPath));
    return result;
  }

  const footer = attribution.footer;
  if (kind === null) return result;

  if (kind === "comment" || kind === "discussion-comment") {
    if (kind === "discussion-comment" && footer === null) return result;
    const parsed = parseArgs(argv, 1, COMMENT_VALUE_FLAGS);
    const body = lastBodyFlag(parsed);
    if (!body) return result;
    const format = (text: string) =>
      footer !== null ? withFooter(text, footer) : withTrailer(text, attribution.trailer);
    if (BODY_FLAGS.has(body.name)) {
      replace(body, format(body.value));
      return result;
    }
    if (!body.value || body.value === "-") {
      return footer !== null ? { refused: STDIN_COMMENT_REFUSAL } : result;
    }
    const loaded = await readFile("Comment body file", body.value);
    if ("refused" in loaded) return loaded;
    const nearPath = hasFlag(parsed, "--attach") ? resolve(body.value) : undefined;
    replace(body, await files.write(format(loaded.content), nearPath));
    return result;
  }

  if (kind === "api-comment") {
    const { flags } = parseArgs(argv, 1, API_VALUE_FLAGS);
    if (!apiMethodAllowsWrite(flags)) return result;
    if (footer === null) {
      if (flags.some((flag) => flag.name === "--input")) return result;
      const bodyFlag = flags.findLast(
        (flag) => API_FIELD_FLAGS.has(flag.name) && flag.value.startsWith("body="),
      );
      if (!bodyFlag) return result;
      const value = bodyFlag.value.slice("body=".length);
      if (!API_TYPED_FIELD_FLAGS.has(bodyFlag.name) || !value.startsWith("@")) {
        replace(bodyFlag, `body=${withTrailer(value, attribution.trailer)}`);
        return result;
      }
      const path = value.slice(1);
      if (!path || path === "-") return result;
      const loaded = await readFile("Comment body file", path);
      if ("refused" in loaded) return loaded;
      replace(
        bodyFlag,
        `body=@${await files.write(withTrailer(loaded.content, attribution.trailer))}`,
      );
      return result;
    }
    const edits: [Flag, () => PromiseLike<string>][] = [];
    for (const flag of flags) {
      if (flag.name === "--input") {
        if (flag.value === "-") return { refused: STDIN_API_REFUSAL };
        const loaded = await readFile("Input file", flag.value);
        if ("refused" in loaded) return loaded;
        const payload = footeredPayload(loaded.content, footer);
        if (payload === null) {
          return {
            refused: `Input file ${JSON.stringify(flag.value)} is not a JSON object, so the attribution footer can't be added to its body.`,
          };
        }
        edits.push([flag, () => files.write(payload)]);
        continue;
      }
      if (!API_FIELD_FLAGS.has(flag.name)) continue;
      const separator = flag.value.indexOf("=");
      const key = flag.value.slice(0, separator);
      if (separator === -1 || !API_BODY_KEYS.has(key)) continue;
      const value = flag.value.slice(separator + 1);
      if (!API_TYPED_FIELD_FLAGS.has(flag.name) || !value.startsWith("@")) {
        const footered = `${key}=${withFooter(value, footer)}`;
        edits.push([flag, async () => footered]);
        continue;
      }
      const path = value.slice(1);
      if (path === "-") return { refused: STDIN_API_REFUSAL };
      const loaded = await readFile("Comment body file", path);
      if ("refused" in loaded) return loaded;
      edits.push([
        flag,
        async () => `${key}=@${await files.write(withFooter(loaded.content, footer))}`,
      ]);
    }
    for (const [flag, edit] of edits) replace(flag, await edit());
    return result;
  }

  if (footer === null) return result;
  if (kind === "api-review-events") return { refused: REVIEW_EVENTS_REFUSAL };
  if (kind === "state-comment") {
    const comment = parseArgs(argv, 1, STATE_VALUE_FLAGS).flags.findLast((flag) =>
      STATE_COMMENT_FLAGS.has(flag.name),
    );
    if (comment?.value.trim()) replace(comment, withFooter(comment.value, footer));
    return result;
  }
  const { flags } = parseArgs(argv, 1, API_VALUE_FLAGS);
  const refused = await refuseGraphqlComment(flags, readFile);
  return refused === null ? result : { refused };
}

function commandKind(argv: readonly string[]): CommandKind | null {
  if (argv[0] === "gh-signed-commit") return "signed-commit";
  if (argv[0] !== "gh") return null;
  const [group, action] = parseArgs(argv, 1, GLOBAL_VALUE_FLAGS).positionals;
  if (group === "pr" && action === "create") return "pr-create";
  if ((group === "pr" || group === "issue") && action === "comment") return "comment";
  if (group === "discussion" && action === "comment") return "discussion-comment";
  if ((group === "pr" || group === "issue") && (action === "close" || action === "reopen")) {
    return "state-comment";
  }
  if (group === "pr" && action === "review") return "comment";
  if (group !== "api") return null;
  const parsed = parseArgs(argv, 1, API_VALUE_FLAGS);
  const endpoint = apiPath(parsed.positionals[1] ?? "");
  if (endpoint === "graphql") return "graphql";
  if (REST_REVIEW_EVENTS_ENDPOINT.test(endpoint)) return "api-review-events";
  if (REST_COMMENT_ENDPOINT.test(endpoint)) return "api-comment";
  return null;
}

function apiMethodAllowsWrite(flags: readonly Flag[]): boolean {
  const method = flags.findLast((flag) => flag.name === "-X" || flag.name === "--method")?.value;
  return method === undefined || WRITE_HTTP_METHOD.test(method);
}

function hasFlag(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags.some((flag) => flag.name === name);
}

function apiPath(endpoint: string): string {
  return endpoint
    .replace(/^https:\/\/api\.github\.com(?=\/)/u, "")
    .replace(/[?#].*$/u, "")
    .replace(/^\/+|\/+$/gu, "");
}

function parseArgs(
  argv: readonly string[],
  start: number,
  valueFlags: ReadonlySet<string>,
): ParsedArgs {
  const flags: Flag[] = [];
  const positionals: string[] = [];
  for (let index = start; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const separator = arg.indexOf("=");
      const name = separator === -1 ? arg : arg.slice(0, separator);
      if (!valueFlags.has(name)) continue;
      if (separator !== -1) {
        flags.push({ name, value: arg.slice(separator + 1), index, prefix: name, separator: "=" });
      } else if (index + 1 < argv.length) {
        index += 1;
        flags.push({ name, value: argv[index]!, index, prefix: null, separator: "" });
      }
      continue;
    }
    if (!arg.startsWith("-") || arg.length === 1) {
      positionals.push(arg);
      continue;
    }
    for (let offset = 1; offset < arg.length; offset += 1) {
      const name = `-${arg[offset]}`;
      if (!valueFlags.has(name)) continue;
      const rest = arg.slice(offset + 1);
      if (rest) {
        const value = rest.startsWith("=") ? rest.slice(1) : rest;
        flags.push({
          name,
          value,
          index,
          prefix: arg.slice(0, offset + 1),
          separator: "=",
        });
      } else if (index + 1 < argv.length) {
        index += 1;
        flags.push({ name, value: argv[index]!, index, prefix: null, separator: "" });
      }
      break;
    }
  }
  return { flags, positionals };
}

function lastBodyFlag({ flags }: ParsedArgs): Flag | undefined {
  return flags.findLast((flag) => BODY_FLAGS.has(flag.name) || BODY_FILE_FLAGS.has(flag.name));
}

function footeredPayload(content: string, footer: string): string | null {
  let payload: unknown;
  try {
    payload = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  const footered = (value: Record<string, unknown>) =>
    typeof value.body === "string" ? { ...value, body: withFooter(value.body, footer) } : value;
  const next = footered(payload);
  if (Array.isArray(payload.comments)) {
    next.comments = payload.comments.map((comment) =>
      isRecord(comment) ? footered(comment) : comment,
    );
  }
  return JSON.stringify(next);
}

async function refuseGraphqlComment(
  flags: readonly Flag[],
  readFile: (
    label: string,
    displayPath: string,
  ) => Promise<{ readonly content: string } | { readonly refused: string }>,
): Promise<string | null> {
  for (const flag of flags) {
    let query: string | null = null;
    if (flag.name === "--input") {
      if (flag.value === "-") return STDIN_GRAPHQL_REFUSAL;
      const loaded = await readFile("Input file", flag.value);
      if ("refused" in loaded) return loaded.refused;
      query = graphqlInputQuery(loaded.content);
      if (query === null) return GRAPHQL_INPUT_REFUSAL;
    } else if (API_FIELD_FLAGS.has(flag.name) && flag.value.startsWith("query=")) {
      const value = flag.value.slice("query=".length);
      if (!API_TYPED_FIELD_FLAGS.has(flag.name) || !value.startsWith("@")) query = value;
      else if (value === "@-") return STDIN_GRAPHQL_REFUSAL;
      else {
        const loaded = await readFile("Query file", value.slice(1));
        if ("refused" in loaded) return loaded.refused;
        query = loaded.content;
      }
    }
    if (query !== null && GRAPHQL_COMMENT_MUTATION.test(query)) return GRAPHQL_REFUSAL;
  }
  return null;
}

function graphqlInputQuery(content: string): string | null {
  let payload: unknown;
  try {
    payload = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  if (payload.query !== undefined && typeof payload.query !== "string") return null;
  const decoded = content.replace(/\\u([0-9a-fA-F]{4})/gu, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
  return `${payload.query ?? ""}\n${decoded}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
