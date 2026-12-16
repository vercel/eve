import { posix } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import type { SandboxSession } from "eve/sandbox";

/** The person a commit or pull request is created for. */
export interface GitHubCoAuthor {
  readonly email: string;
  readonly name: string;
}

const TRAILER_LINE = /^[A-Za-z0-9][A-Za-z0-9-]*: \S/u;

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

const COMMENT_PATH = /^\/?repos\/(?:[^/?\s]+\/){2,}(?:comments|reviews|replies)(?:[/?]|$)/u;
const stringOption = (short?: string) => ({ type: "string" as const, ...(short && { short }) });
const BODY_OPTIONS = {
  repo: stringOption("R"),
  body: stringOption("b"),
  "body-file": stringOption("F"),
  attach: stringOption(),
  title: stringOption("t"),
  template: stringOption("T"),
  head: stringOption("H"),
  base: stringOption("B"),
  label: stringOption("l"),
  milestone: stringOption("m"),
  project: stringOption("p"),
};
const CREATE_OPTIONS = {
  ...BODY_OPTIONS,
  assignee: stringOption("a"),
  reviewer: stringOption("r"),
};
const API_OPTIONS = {
  field: stringOption("F"),
  "raw-field": stringOption("f"),
  method: stringOption("X"),
  header: stringOption("H"),
  input: stringOption(),
  hostname: stringOption(),
  cache: stringOption(),
  preview: stringOption("p"),
  jq: stringOption("q"),
  template: stringOption("t"),
};

function ghBody(argv: readonly string[]) {
  if (argv[0] !== "gh") return;
  const api = argv[1] === "api";
  const parse = (options: ParseArgsOptionsConfig) =>
    parseArgs({ args: [...argv], options, strict: false, tokens: true });
  let parsed = parse(api ? API_OPTIONS : BODY_OPTIONS);
  const [, command, action] = parsed.positionals;
  if (command === "pr" && action === "create") parsed = parse(CREATE_OPTIONS);
  const { tokens, values } = parsed;
  if (api) {
    if (!COMMENT_PATH.test(action ?? "") || values.input !== undefined) return;
    if (values.method !== undefined && !/^=?(?:POST|PATCH|PUT)$/iu.test(String(values.method)))
      return;
  } else if (command === "pr") {
    if (!["create", "comment", "review"].includes(action ?? "")) return;
  } else if (command !== "issue" || action !== "comment") return;

  const names = api ? ["field", "raw-field"] : ["body", "body-file"];
  for (const token of tokens.reverse()) {
    if (token.kind !== "option" || token.value === undefined || !names.includes(token.name))
      continue;
    const { name, inlineValue, index, rawName } = token;
    const short = inlineValue && rawName.length === 2;
    const value = short ? token.value.replace(/^=/u, "") : token.value;
    if (api && !value.startsWith("body=")) continue;
    const file = name === "body-file" || (name === "field" && value.startsWith("body=@"));
    const key = api ? (file ? "body=@" : "body=") : "";
    const option = argv[index]!;
    const prefix = inlineValue ? option.slice(0, option.length - token.value.length) : "";
    return {
      index: inlineValue ? index : index + 1,
      prefix: prefix + (short ? "=" : "") + key,
      value: value.slice(key.length),
      file,
      attachments: !api && values.attach !== undefined,
    };
  }
}

export async function attributeCommand(
  argv: readonly string[],
  resolveAuthor: () => GitHubCoAuthor | null | PromiseLike<GitHubCoAuthor | null>,
  sandbox: Pick<SandboxSession, "readTextFile" | "writeTextFile">,
  workingDirectory: string,
  bodyFile: string,
): Promise<{ argv: readonly string[]; bodyFile?: string } | { readonly missingBodyFile: string }> {
  const body = ghBody(argv);
  if (!body && argv[0] !== "gh-signed-commit") return { argv };
  if (body?.file && (!body.value || body.value === "-")) return { argv };
  const author = await resolveAuthor();
  if (!author) return { argv };
  const trailer = coAuthorTrailer(author);
  const result = [...argv];
  if (!body) {
    const index = result.lastIndexOf("-b");
    if (index === -1) result.push("-b", trailer);
    else result[index + 1] = withTrailer(result[index + 1] ?? "", trailer);
    return { argv: result };
  }
  if (!body.file) {
    result[body.index] = body.prefix + withTrailer(body.value, trailer);
    return { argv: result };
  }
  const source = posix.resolve(workingDirectory, body.value);
  const content = await sandbox.readTextFile({ path: source });
  if (content === null) return { missingBodyFile: body.value };
  const copy = body.attachments
    ? posix.join(posix.dirname(source), `.${posix.basename(bodyFile)}`)
    : bodyFile;
  await sandbox.writeTextFile({ content: withTrailer(content, trailer), path: copy });
  result[body.index] = body.prefix + copy;
  return { argv: result, bodyFile: copy };
}
