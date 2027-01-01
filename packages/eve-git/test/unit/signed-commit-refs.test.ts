import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(
  new URL("../../../eve/src/shared/gh-signed-commit.cjs", import.meta.url),
);

async function runCli(args: readonly string[]): Promise<{ code: number; stderr: string }> {
  try {
    await execFileAsync(process.execPath, [SCRIPT_PATH, ...args], {
      env: { PATH: process.env.PATH ?? "" },
    });
    return { code: 0, stderr: "" };
  } catch (error) {
    const { code, stderr } = error as { code?: number; stderr?: string };
    return { code: code ?? 1, stderr: stderr ?? "" };
  }
}

describe("gh-signed-commit ref validation", () => {
  for (const [flag, args] of [
    ["--branch", ["--repo", "owner/repo", "--branch", "--upload-pack=custom-cmd", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "-f", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "feat/a..b", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "feat/with space", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "feat\nline", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "main@{0}", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "a\\b", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "+HEAD:refs/heads/main", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "a:b", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "/leading", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "trailing/", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "a//b", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", ".hidden", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "trailing.", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "foo.lock", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "dir/foo.lock/bar", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "feat~1", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "feat^1", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "feat?glob", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "feat*glob", "-m", "hi"]],
    ["--branch", ["--repo", "owner/repo", "--branch", "feat[0]", "-m", "hi"]],
    [
      "--base",
      ["--repo", "owner/repo", "--branch", "feat/ok", "--base", "--exec=custom-cmd", "-m", "hi"],
    ],
    ["--base", ["--repo", "owner/repo", "--branch", "feat/ok", "--base", "-main", "-m", "hi"]],
    ["--base", ["--repo", "owner/repo", "--branch", "feat/ok", "--base", "+main", "-m", "hi"]],
    ["--base", ["--repo", "owner/repo", "--branch", "feat/ok", "--base", "a:b", "-m", "hi"]],
    ["--base", ["--repo", "owner/repo", "--branch", "feat/ok", "--base", "a..b", "-m", "hi"]],
    [
      "--merge",
      ["--repo", "owner/repo", "--branch", "feat/ok", "--merge", "--upload-pack=custom-cmd"],
    ],
    ["--merge", ["--repo", "owner/repo", "--branch", "feat/ok", "--merge", "-main"]],
    [
      "--merge",
      ["--repo", "owner/repo", "--branch", "feat/ok", "--merge", "+HEAD:refs/heads/main"],
    ],
    ["--merge", ["--repo", "owner/repo", "--branch", "feat/ok", "--merge", "a:b"]],
    ["--merge", ["--repo", "owner/repo", "--branch", "feat/ok", "--merge", "main..other"]],
    ["--merge", ["--repo", "owner/repo", "--branch", "feat/ok", "--merge", "main\tref"]],
  ] as const) {
    test(`rejects unsafe ${flag} value (${JSON.stringify(args)})`, async () => {
      const result = await runCli(args);
      assert.equal(result.code, 1);
      assert.match(result.stderr, new RegExp(`invalid ${flag} ref`, "u"));
    });
  }

  test("rejects missing value for --base", async () => {
    const result = await runCli(["--repo", "owner/repo", "--branch", "feat/ok", "--base"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--base ref is required/u);
  });

  for (const [label, args] of [
    ["nested dotted branch", ["--repo", "owner/repo", "--branch", "feat/foo-1.2", "-m", "hi"]],
    ["hash branch", ["--repo", "owner/repo", "--branch", "main#hotfix", "-m", "hi"]],
    [
      "valid --base and --merge",
      [
        "--repo",
        "owner/repo",
        "--branch",
        "feat/foo-1.2",
        "--base",
        "release/v1.0",
        "--merge",
        "0123456789abcdef0123456789abcdef01234567",
      ],
    ],
  ] as const) {
    test(`accepts valid refs for ${label} and proceeds to GH_TOKEN check`, async () => {
      const result = await runCli(args);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /GH_TOKEN is not set/u);
    });
  }
});
