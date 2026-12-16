import type { SandboxSession } from "eve/sandbox";

import { shellQuote } from "./shell.ts";

type RootSandbox = Pick<SandboxSession, "resolvePath" | "run">;

const MAX_ERROR_DETAIL_CHARS = 2_000;

export type RepositoryRoot =
  | { readonly root: string }
  | { readonly refused: string; readonly outsideWorkTree?: boolean };

export async function validateRepositoryRoot(
  sandbox: RootSandbox,
  root: string,
): Promise<RepositoryRoot> {
  if (!root.startsWith("/")) return { refused: "root must be an absolute sandbox path" };
  const workspacePath = sandbox.resolvePath("");
  const command = [
    `w=$(realpath -e -- ${shellQuote(workspacePath)} 2>&1) || { printf '%s' "$w" >&2; exit 21; }`,
    `r=$(realpath -e -- ${shellQuote(root)} 2>&1) || { printf '%s' "$r" >&2; exit 22; }`,
    `printf '%s\\0%s\\0' "$w" "$r"`,
    `case "$r" in "$w"|"$w"/*) ;; *) [ "$w" = "/" ] || exit 23 ;; esac`,
    `LC_ALL=C git -C "$r" rev-parse --show-toplevel || exit 24`,
  ].join("\n");
  const result = await sandbox.run({ command });
  const detail = (result.stderr.trim() || result.stdout.trim() || "no command output").slice(
    0,
    MAX_ERROR_DETAIL_CHARS,
  );
  if (result.exitCode === 21) {
    throw new Error(`sandbox workspace could not be resolved: ${detail}`);
  }
  const parts = result.stdout.split("\0");
  if (result.exitCode === 22 || (result.exitCode !== 0 && parts.length < 3)) {
    return { refused: `root could not be resolved: ${detail}` };
  }
  const [workspace, resolved, topRaw = ""] = parts;
  if (!workspace) {
    throw new Error("sandbox workspace returned an invalid realpath");
  }
  if (!resolved) {
    throw new Error("root returned an invalid realpath");
  }
  const inside =
    workspace === "/" || resolved === workspace || resolved.startsWith(`${workspace}/`);
  if (result.exitCode === 23 || !inside) {
    return { refused: `root resolves outside the workspace ${workspace}: ${resolved}` };
  }
  if (result.exitCode !== 0 || topRaw.trim() !== resolved) {
    return {
      refused: `root is not a git work tree root: ${root}`,
      outsideWorkTree: result.exitCode === 24 && /not a git repository/u.test(result.stderr),
    };
  }
  return { root: resolved };
}
