import { posix } from "node:path";
import type { SandboxSession } from "eve/sandbox";

/** The person a commit or pull request is created for. */
export interface GitHubCoAuthor {
  readonly email: string;
  readonly name: string;
}

const BODY_FLAGS = new Set(["-b", "--body"]);
const BODY_FILE_FLAGS = new Set(["-F", "--body-file"]);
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

const API_FIELD_FLAGS = new Set(["-f", "--raw-field", "-F", "--field"]);
const COMMENT_PATH = /^\/?repos\/\S+\/(?:comments|reviews|replies)(?:\/|\?|$)/u;

export function isAttributable(argv: readonly string[]): boolean {
  return argv[0] === "gh-signed-commit" || bodyCommand(argv) || commentApiCall(argv);
}

function bodyCommand(argv: readonly string[]): boolean {
  if (argv[0] !== "gh") return false;
  if (argv[1] === "pr") return ["create", "comment", "review"].includes(argv[2] ?? "");
  return argv[1] === "issue" && argv[2] === "comment";
}

function commentApiCall(argv: readonly string[]): boolean {
  if (argv[0] !== "gh" || argv[1] !== "api") return false;
  return argv.slice(2).some((value) => COMMENT_PATH.test(value)) && apiBodyField(argv) !== null;
}

function apiBodyField(argv: readonly string[]): { index: number; inline: boolean } | null {
  for (let index = argv.length - 1; index >= 2; index -= 1) {
    const [flag, inline] = splitInline(argv[index]!);
    if (!API_FIELD_FLAGS.has(flag)) continue;
    const field = inline ?? argv[index + 1];
    if (field?.startsWith("body="))
      return { index: inline === undefined ? index + 1 : index, inline: inline !== undefined };
  }
  return null;
}

export async function attributeCommand(
  argv: readonly string[],
  trailer: string,
  sandbox: Pick<SandboxSession, "readTextFile" | "writeTextFile">,
  workingDirectory: string,
  bodyFile: string,
): Promise<string[] | { readonly missingBodyFile: string }> {
  const result = [...argv];
  if (argv[0] === "gh-signed-commit") {
    const index = result.lastIndexOf("-b");
    if (index === -1) result.push("-b", trailer);
    else result[index + 1] = withTrailer(result[index + 1] ?? "", trailer);
    return result;
  }
  if (commentApiCall(argv))
    return attributeApiBody(result, trailer, sandbox, workingDirectory, bodyFile);
  if (!bodyCommand(argv)) return result;
  for (let index = result.length - 1; index >= 3; index -= 1) {
    const value = result[index]!;
    const [flag, inline] = splitInline(value);
    if (BODY_FLAGS.has(flag)) {
      const body = withTrailer(inline ?? result[index + 1] ?? "", trailer);
      if (inline === undefined) result[index + 1] = body;
      else result[index] = `${flag}=${body}`;
      return result;
    }
    if (BODY_FILE_FLAGS.has(flag)) {
      const path = inline ?? result[index + 1];
      if (!path || path === "-") return result;
      const content = await sandbox.readTextFile({ path: posix.resolve(workingDirectory, path) });
      if (content === null) return { missingBodyFile: path };
      await sandbox.writeTextFile({ content: withTrailer(content, trailer), path: bodyFile });
      if (inline === undefined) result[index + 1] = bodyFile;
      else result[index] = `${flag}=${bodyFile}`;
      return result;
    }
  }
  return result;
}

async function attributeApiBody(
  argv: string[],
  trailer: string,
  sandbox: Pick<SandboxSession, "readTextFile" | "writeTextFile">,
  workingDirectory: string,
  bodyFile: string,
): Promise<string[] | { readonly missingBodyFile: string }> {
  const found = apiBodyField(argv)!;
  const original = argv[found.index]!;
  const [flag, inline] = found.inline ? splitInline(original) : [undefined, original];
  const value = inline!.slice("body=".length);
  const typed =
    flag === undefined
      ? ["-F", "--field"].includes(argv[found.index - 1]!)
      : ["-F", "--field"].includes(flag);
  let field: string;
  if (typed && value.startsWith("@")) {
    const path = value.slice(1);
    if (!path || path === "-") return argv;
    const content = await sandbox.readTextFile({ path: posix.resolve(workingDirectory, path) });
    if (content === null) return { missingBodyFile: path };
    await sandbox.writeTextFile({ content: withTrailer(content, trailer), path: bodyFile });
    field = `body=@${bodyFile}`;
  } else {
    field = `body=${withTrailer(value, trailer)}`;
  }
  argv[found.index] = flag === undefined ? field : `${flag}=${field}`;
  return argv;
}

function splitInline(value: string): [string, string | undefined] {
  if (!value.startsWith("--")) {
    if (!value.startsWith("-") || value.length <= 2) return [value, undefined];
    const rest = value.slice(2);
    return [value.slice(0, 2), rest.startsWith("=") ? rest.slice(1) : rest];
  }
  const separator = value.indexOf("=");
  return separator === -1
    ? [value, undefined]
    : [value.slice(0, separator), value.slice(separator + 1)];
}
