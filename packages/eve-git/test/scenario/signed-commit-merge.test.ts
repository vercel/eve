import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, test } from "node:test";

import { GH_SIGNED_COMMIT_SOURCE } from "../../extension/lib/signed-commit.ts";

const execFileAsync = promisify(execFile);
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "eve-git test",
  GIT_AUTHOR_EMAIL: "eve-git@example.test",
  GIT_COMMITTER_NAME: "eve-git test",
  GIT_COMMITTER_EMAIL: "eve-git@example.test",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "core.hooksPath",
  GIT_CONFIG_VALUE_1: "/dev/null",
};

const FAKE_GITHUB = String.raw`
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const remote = process.env.FAKE_REMOTE;
const verified = process.env.FAKE_VERIFIED !== "false";
const git = (args, options = {}) =>
  execFileSync("git", ["--git-dir", remote, ...args], { encoding: "utf8", ...options }).trim();
const gitBuf = (args, options = {}) =>
  execFileSync("git", ["--git-dir", remote, ...args], options);

globalThis.fetch = async (url, init = {}) => {
  const method = init.method ?? "GET";
  const pathname = new URL(url).pathname;
  const body = init.body ? JSON.parse(init.body) : undefined;
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ method, pathname, body }) + "\n");

  if (pathname === "/repos/owner/repo") return Response.json({ default_branch: "main" });

  if (pathname.includes("/git/ref/")) {
    const ref = decodeURIComponent(pathname.split("/git/ref/")[1]);
    try {
      const sha = git(["rev-parse", "--verify", "refs/" + ref], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      return Response.json({ object: { sha } });
    } catch {
      return Response.json({}, { status: 404 });
    }
  }

  if (pathname.endsWith("/git/refs") && method === "POST") {
    git(["update-ref", body.ref, body.sha, ""]);
    return Response.json({ object: { sha: body.sha } }, { status: 201 });
  }

  if (pathname.includes("/git/refs/") && method === "PATCH") {
    const ref = "refs/" + decodeURIComponent(pathname.split("/git/refs/")[1]);
    const current = git(["rev-parse", "--verify", ref]);
    if (!body.force) {
      try {
        git(["merge-base", "--is-ancestor", current, body.sha]);
      } catch {
        return Response.json({ message: "Update is not a fast forward" }, { status: 422 });
      }
    }
    git(["update-ref", ref, body.sha, current]);
    return Response.json({ object: { sha: body.sha } });
  }

  if (pathname.endsWith("/git/blobs") && method === "POST") {
    const data = body.encoding === "base64" ? Buffer.from(body.content, "base64") : Buffer.from(body.content);
    const sha = gitBuf(["hash-object", "-w", "--stdin"], { input: data }).toString("utf8").trim();
    return Response.json({ sha }, { status: 201 });
  }

  if (pathname.endsWith("/git/trees") && method === "POST") {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(path.dirname(remote), "tree-index") };
    if (fs.existsSync(env.GIT_INDEX_FILE)) fs.rmSync(env.GIT_INDEX_FILE);
    if (body.base_tree) git(["read-tree", body.base_tree], { env });
    for (const item of body.tree) {
      if (item.sha === null) {
        git(["update-index", "-z", "--index-info"], {
          env,
          input: "0 " + "0".repeat(40) + "\t" + item.path + "\0",
        });
      } else {
        git(["update-index", "--add", "--cacheinfo", item.mode + "," + item.sha + "," + item.path], {
          env,
        });
      }
    }
    const sha = git(["write-tree"], { env });
    return Response.json({ sha }, { status: 201 });
  }

  if (pathname.endsWith("/git/commits") && method === "POST") {
    const args = ["commit-tree", body.tree];
    for (const parent of body.parents || []) args.push("-p", parent);
    args.push("-m", body.message);
    const sha = git(args);
    const verification = verified
      ? { verified: true, reason: "valid" }
      : { verified: false, reason: "unsigned" };
    return Response.json({ sha, verification }, { status: 201 });
  }

  if (pathname.endsWith("/merges") && method === "POST") {
    const baseRef = "refs/heads/" + body.base;
    const baseSha = git(["rev-parse", "--verify", baseRef]);
    const headSha = git(["rev-parse", "--verify", body.head]);
    try {
      git(["merge-base", "--is-ancestor", headSha, baseSha]);
      return new Response(null, { status: 204 });
    } catch {}
    let mergedTree;
    try {
      mergedTree = git(["merge-tree", "--write-tree", baseSha, headSha]).split("\n")[0].trim();
    } catch {
      return Response.json({ message: "Merge conflict" }, { status: 409 });
    }
    const message = body.commit_message || "Merge " + body.head + " into " + body.base;
    const sha = git(["commit-tree", mergedTree, "-p", baseSha, "-p", headSha, "-m", message]);
    git(["update-ref", baseRef, sha, baseSha]);
    const verification = verified
      ? { verified: true, reason: "valid" }
      : { verified: false, reason: "unsigned" };
    return Response.json({ sha, commit: { verification } }, { status: 201 });
  }

  if (pathname === "/graphql") {
    const { input } = body.variables;
    const env = { ...process.env, GIT_INDEX_FILE: path.join(path.dirname(remote), "api-index") };
    git(["read-tree", input.expectedHeadOid], { env });
    for (const { path: file } of input.fileChanges.deletions) {
      git(["update-index", "-z", "--index-info"], {
        env,
        input: "0 " + "0".repeat(40) + "\t" + file + "\0",
      });
    }
    for (const { path: file, contents } of input.fileChanges.additions) {
      const blob = git(["hash-object", "-w", "--stdin"], { input: Buffer.from(contents, "base64") });
      const mode =
        git(["--literal-pathspecs", "ls-files", "--stage", "--", file], { env }).split(" ")[0] ||
        "100644";
      git(["update-index", "--add", "--cacheinfo", mode + "," + blob + "," + file], { env });
    }
    const fullMessage = input.message.body
      ? input.message.headline + "\n\n" + input.message.body
      : input.message.headline;
    const oid = git(["commit-tree", git(["write-tree"], { env }), "-p", input.expectedHeadOid, "-m", fullMessage]);
    git(["update-ref", "refs/heads/" + input.branch.branchName, oid, input.expectedHeadOid]);
    return Response.json({ data: { createCommitOnBranch: { commit: { oid } } } });
  }

  throw new Error("Unexpected request: " + method + " " + url);
};
`;

interface LoggedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly body?: Record<string, unknown>;
}

let dir: string;
let remote: string;
let work: string;
let log: string;
let script: string;
let preload: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "eve-git-merge-"));
  remote = join(dir, "remote.git");
  work = join(dir, "work");
  log = join(dir, "requests.jsonl");
  script = join(dir, "gh-signed-commit.cjs");
  preload = join(dir, "github.cjs");
  await writeFile(script, GH_SIGNED_COMMIT_SOURCE);
  await writeFile(preload, FAKE_GITHUB);
  await writeFile(log, "");
  await git(dir, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  await git(dir, "clone", "--quiet", `file://${remote}`, work);
  await writeFile(join(work, "shared.txt"), "base\n");
  await writeFile(join(work, "script.sh"), "#!/bin/sh\necho base\n");
  await chmod(join(work, "script.sh"), 0o755);
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", "base");
  await git(work, "push", "--quiet", "origin", "main");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("--merge merges conflict-free branches on GitHub, syncs shallow clones, handles 204/409, and works outside a repo", async () => {
  await git(work, "checkout", "-b", "feature");
  await writeFile(join(work, "feature.txt"), "feature\n");
  await git(work, "add", "feature.txt");
  await git(work, "commit", "--quiet", "-m", "feature commit");
  await git(work, "push", "--quiet", "origin", "feature");

  await git(work, "checkout", "main");
  await writeFile(join(work, "main-only.txt"), "from main\n");
  await git(work, "add", "main-only.txt");
  await git(work, "commit", "--quiet", "-m", "main commit");
  await git(work, "push", "--quiet", "origin", "main");

  const shallow = join(dir, "shallow");
  await git(
    dir,
    "clone",
    "--quiet",
    "--depth",
    "1",
    "--branch",
    "feature",
    `file://${remote}`,
    shallow,
  );
  await writeFile(join(shallow, "untracked.txt"), "preserve me\n");

  const { stdout } = await runSignedCommit(
    [
      "--repo",
      "owner/repo",
      "--branch",
      "feature",
      "--merge",
      "main",
      "-b",
      "Co-authored-by: bot <bot@example.test>",
    ],
    { cwd: shallow },
  );
  const mergeOid = stdout.trim();
  const parents = (await git(remote, "show", "-s", "--format=%P", mergeOid)).split(" ");
  assert.equal(parents.length, 2);
  assert.match(
    await git(remote, "show", "-s", "--format=%B", mergeOid),
    /Merge main into feature\n\nCo-authored-by: bot <bot@example\.test>/u,
  );
  assert.equal(await git(shallow, "rev-parse", "HEAD"), mergeOid);
  assert.equal(await git(shallow, "symbolic-ref", "--short", "HEAD"), "feature");
  assert.equal(await git(shallow, "rev-parse", "--is-shallow-repository"), "true");
  assert.equal(await readFile(join(shallow, "main-only.txt"), "utf8"), "from main\n");
  assert.equal(await readFile(join(shallow, "untracked.txt"), "utf8"), "preserve me\n");
  assert.equal(await git(shallow, "status", "--porcelain"), "?? untracked.txt");

  const noop = await runSignedCommit(
    ["--repo", "owner/repo", "--branch", "feature", "--merge", "main"],
    { cwd: shallow },
  );
  assert.equal(noop.stdout.trim(), mergeOid);

  await git(work, "checkout", "main");
  await writeFile(join(work, "main-two.txt"), "second main\n");
  await git(work, "add", "main-two.txt");
  await git(work, "commit", "--quiet", "-m", "main commit 2");
  await git(work, "push", "--quiet", "origin", "main");

  const nonRepo = join(dir, "no-repo");
  await mkdir(nonRepo);
  const remoteOnly = await runSignedCommit(
    ["--repo", "owner/repo", "--branch", "feature", "--merge", "main"],
    { cwd: nonRepo },
  );
  assert.equal(await git(remote, "rev-parse", "feature"), remoteOnly.stdout.trim());

  await git(work, "checkout", "feature");
  await git(work, "pull", "--quiet", "origin", "feature");
  await writeFile(join(work, "shared.txt"), "feature side\n");
  await git(work, "add", "shared.txt");
  await git(work, "commit", "--quiet", "-m", "feature conflict");
  await git(work, "push", "--quiet", "origin", "feature");
  await git(work, "checkout", "main");
  await writeFile(join(work, "shared.txt"), "main side\n");
  await git(work, "add", "shared.txt");
  await git(work, "commit", "--quiet", "-m", "main conflict");
  await git(work, "push", "--quiet", "origin", "main");

  await git(work, "checkout", "feature");
  const headBeforeConflict = await git(work, "rev-parse", "HEAD");
  await assert.rejects(
    runSignedCommit(["--repo", "owner/repo", "--branch", "feature", "--merge", "main"]),
    (error: unknown) => {
      const { code, stderr } = error as { code: number; stderr: string };
      assert.equal(code, 1);
      assert.match(stderr, /merge conflict.*git merge main/u);
      return true;
    },
  );
  assert.equal(await git(work, "rev-parse", "HEAD"), headBeforeConflict);
});

test("app principal publishes a locally resolved merge as one verified two-parent commit via Git Data API", async () => {
  await git(work, "checkout", "-b", "feature");
  await writeFile(join(work, "shared.txt"), "feature version\n");
  await writeFile(join(work, "feature-only.txt"), "unchanged feature file\n");
  await writeFile(join(work, "script.sh"), "#!/bin/sh\necho feature\n");
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", "feature changes");
  await git(work, "push", "--quiet", "origin", "feature");
  const featureHead = await git(work, "rev-parse", "HEAD");

  await git(work, "checkout", "main");
  await writeFile(join(work, "shared.txt"), "main version\n");
  await writeFile(join(work, "main-only.txt"), "unchanged main file\n");
  await writeFile(join(work, "script.sh"), "#!/bin/sh\necho main\n");
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", "main changes");
  await git(work, "push", "--quiet", "origin", "main");
  const mainHead = await git(work, "rev-parse", "HEAD");

  await git(work, "checkout", "feature");
  await assert.rejects(git(work, "merge", "main"));
  await writeFile(join(work, "shared.txt"), "resolved content\n");
  await writeFile(join(work, "script.sh"), "#!/bin/sh\necho resolved\n");
  await chmod(join(work, "script.sh"), 0o755);
  await symlink("shared.txt", join(work, "resolved-link"));
  await git(work, "add", "shared.txt", "script.sh", "resolved-link");
  await writeFile(join(work, "untracked.txt"), "keep\n");
  const expectedTree = await git(work, "write-tree");

  const { stdout } = await runSignedCommit(
    [
      "--repo",
      "owner/repo",
      "--branch",
      "feature",
      "-m",
      "Merge main into feature",
      "-b",
      "Co-authored-by: bot <bot@example.test>",
    ],
    { principalType: "app" },
  );
  const oid = stdout.trim();
  const requests = await readRequests();

  assert.equal(await git(remote, "rev-parse", "feature"), oid);
  assert.equal(await git(remote, "rev-parse", "feature^{tree}"), expectedTree);
  assert.deepEqual((await git(remote, "show", "-s", "--format=%P", oid)).split(" "), [
    featureHead,
    mainHead,
  ]);
  assert.equal(
    await git(remote, "ls-tree", "feature", "script.sh"),
    await git(work, "ls-tree", "HEAD", "script.sh"),
  );
  assert.match(await git(remote, "ls-tree", "feature", "resolved-link"), /^120000 blob /u);

  const commitCalls = requests.filter(
    (r) => r.pathname.endsWith("/git/commits") && r.method === "POST",
  );
  assert.equal(commitCalls.length, 1);
  assert.equal(commitCalls[0]?.body?.author, undefined);
  assert.equal(commitCalls[0]?.body?.committer, undefined);
  assert.equal(commitCalls[0]?.body?.signature, undefined);

  const blobCalls = requests.filter(
    (r) => r.pathname.endsWith("/git/blobs") && r.method === "POST",
  );
  assert.equal(blobCalls.length, 3);
  assert.equal(requests.filter((r) => r.pathname === "/graphql").length, 0);

  assert.equal(await git(work, "rev-parse", "HEAD"), oid);
  assert.equal(await git(work, "status", "--porcelain"), "?? untracked.txt");
  await assert.rejects(git(work, "rev-parse", "--verify", "MERGE_HEAD"));
});

test("user principal publishes complex resolved conflicts with real two-parent merge and trailers on every commit", async () => {
  await writeFile(join(work, "mod-del.txt"), "base\n");
  await writeFile(join(work, "del-mod.txt"), "base\n");
  await writeFile(join(work, "ren.txt"), "line1\nline2\nline3\nline4\nline5\n");
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", "conflict fixtures");
  await git(work, "push", "--quiet", "origin", "main");

  await git(work, "checkout", "-b", "feature");
  await writeFile(join(work, "shared.txt"), "feature\n");
  await writeFile(join(work, "add-add.txt"), "feature add\n");
  await writeFile(join(work, "mod-del.txt"), "feature edit\n");
  await rm(join(work, "del-mod.txt"));
  await writeFile(join(work, "ren.txt"), "line1-feature\nline2\nline3\nline4\nline5\n");
  await writeFile(join(work, "df"), "feature file\n");
  await writeFile(join(work, "feature-only.txt"), "keep feature only\n");
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", "feature side");
  await git(work, "push", "--quiet", "origin", "feature");
  const featureHead = await git(work, "rev-parse", "HEAD");

  await git(work, "checkout", "main");
  await writeFile(join(work, "shared.txt"), "main\n");
  await writeFile(join(work, "add-add.txt"), "main add\n");
  await rm(join(work, "mod-del.txt"));
  await writeFile(join(work, "del-mod.txt"), "main edit\n");
  await rm(join(work, "ren.txt"));
  await writeFile(join(work, "ren-moved.txt"), "line1-main\nline2\nline3\nline4\nline5\n");
  await mkdir(join(work, "df"));
  await writeFile(join(work, "df", "child.txt"), "main dir\n");
  await writeFile(join(work, "main-only.txt"), "unrelated main file\n");
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", "main side");
  await git(work, "push", "--quiet", "origin", "main");
  const mainHead = await git(work, "rev-parse", "HEAD");

  await git(work, "checkout", "feature");
  await assert.rejects(git(work, "merge", "main"));
  await writeFile(join(work, "shared.txt"), "resolved both\n");
  await writeFile(join(work, "add-add.txt"), "resolved add-add\n");
  await writeFile(join(work, "mod-del.txt"), "keep modified\n");
  await rm(join(work, "del-mod.txt"), { force: true });
  await writeFile(join(work, "ren-moved.txt"), "line1-resolved\nline2\nline3\nline4\nline5\n");
  await rm(join(work, "ren.txt"), { force: true });
  await rm(join(work, "df"), { recursive: true, force: true });
  await writeFile(join(work, "df"), "keep file\n");
  await git(work, "add", "-A");
  const expectedTree = await git(work, "write-tree");

  const body =
    "Resolved main conflicts.\n\nSigned-off-by: Alice <alice@example.test>\nCo-authored-by: bot <bot@example.test>";
  const { stdout } = await runSignedCommit(
    ["--repo", "owner/repo", "--branch", "feature", "-m", "Merge main into feature", "-b", body],
    { principalType: "user" },
  );
  const finalOid = stdout.trim();

  assert.equal(await git(remote, "rev-parse", "feature"), finalOid);
  assert.equal(await git(remote, "rev-parse", "feature^{tree}"), expectedTree);
  assert.equal(await git(remote, "merge-base", "feature", "main"), mainHead);

  const commits = (
    await git(remote, "rev-list", `${featureHead}..${finalOid}`, "--first-parent")
  ).split("\n");
  assert.equal(commits.length, 3);
  const mergeParents = (await git(remote, "show", "-s", "--format=%P", commits[1]!)).split(" ");
  assert.equal(mergeParents.length, 2);
  assert.equal(mergeParents[1], mainHead);

  for (const sha of commits) {
    const msg = await git(remote, "show", "-s", "--format=%B", sha);
    assert.match(msg, /Signed-off-by: Alice <alice@example\.test>/u);
    assert.match(msg, /Co-authored-by: bot <bot@example\.test>/u);
  }

  const uploadedPaths = (await readRequests())
    .filter((r) => r.pathname === "/graphql")
    .flatMap((r) => {
      const variables = r.body?.variables as
        | { input: { fileChanges: { additions: { path: string }[] } } }
        | undefined;
      return variables ? variables.input.fileChanges.additions.map((a) => a.path) : [];
    });
  assert.ok(!uploadedPaths.includes("main-only.txt"));
  assert.ok(!uploadedPaths.includes("feature-only.txt"));

  assert.equal(await git(work, "rev-parse", "HEAD"), finalOid);
  assert.equal(await git(work, "status", "--porcelain"), "");
  await assert.rejects(git(work, "rev-parse", "--verify", "MERGE_HEAD"));
});

test("conflict-free local merge uses one server-side merge commit, or two when extra edits are staged", async () => {
  await git(work, "checkout", "-b", "feature");
  await writeFile(join(work, "feature.txt"), "feature\n");
  await git(work, "add", "feature.txt");
  await git(work, "commit", "--quiet", "-m", "feature");
  await git(work, "push", "--quiet", "origin", "feature");

  await git(work, "checkout", "main");
  await writeFile(join(work, "main-only.txt"), "main\n");
  await git(work, "add", "main-only.txt");
  await git(work, "commit", "--quiet", "-m", "main");
  await git(work, "push", "--quiet", "origin", "main");

  await git(work, "checkout", "feature");
  await git(work, "merge", "--no-commit", "--no-ff", "main");
  const { stdout } = await runSignedCommit(
    ["--repo", "owner/repo", "--branch", "feature", "-m", "Merge main"],
    { principalType: "user" },
  );
  assert.equal(await git(work, "rev-parse", "HEAD"), stdout.trim());
  assert.equal((await readRequests()).filter((r) => r.pathname === "/graphql").length, 0);

  await writeFile(log, "");
  await git(work, "checkout", "main");
  await writeFile(join(work, "main-two.txt"), "main2\n");
  await git(work, "add", "main-two.txt");
  await git(work, "commit", "--quiet", "-m", "main 2");
  await git(work, "push", "--quiet", "origin", "main");

  await git(work, "checkout", "feature");
  await git(work, "merge", "--no-commit", "--no-ff", "main");
  await writeFile(join(work, "feature.txt"), "adapted to main2\n");
  await git(work, "add", "feature.txt");
  const expectedTree = await git(work, "write-tree");

  const second = await runSignedCommit(
    ["--repo", "owner/repo", "--branch", "feature", "-m", "Merge main 2"],
    { principalType: "user" },
  );
  assert.equal(await git(remote, "rev-parse", "feature^{tree}"), expectedTree);
  assert.equal(await git(work, "rev-parse", "HEAD"), second.stdout.trim());
  assert.equal((await readRequests()).filter((r) => r.pathname === "/graphql").length, 1);
});

test("rejects unresolved conflicts, stale local HEAD, unsupported user-token modes, and unverified signatures before mutating the branch", async () => {
  await git(work, "checkout", "-b", "feature");
  await writeFile(join(work, "shared.txt"), "feature\n");
  await git(work, "add", "shared.txt");
  await git(work, "commit", "--quiet", "-m", "feature");
  await git(work, "push", "--quiet", "origin", "feature");
  const featureHead = await git(work, "rev-parse", "HEAD");

  await git(work, "checkout", "main");
  await writeFile(join(work, "shared.txt"), "main\n");
  await git(work, "add", "shared.txt");
  await git(work, "commit", "--quiet", "-m", "main");
  await git(work, "push", "--quiet", "origin", "main");

  await git(work, "checkout", "feature");
  await assert.rejects(git(work, "merge", "main"));

  await assert.rejects(
    runSignedCommit(["--repo", "owner/repo", "--branch", "feature"]),
    (error: unknown) =>
      /unresolved merge conflicts remain/u.test(String((error as { stderr?: string }).stderr)),
  );
  assert.equal(await readFile(log, "utf8"), "");

  await writeFile(join(work, "shared.txt"), "resolved\n");
  await writeFile(join(work, "new-exec.sh"), "#!/bin/sh\nexit 0\n");
  await chmod(join(work, "new-exec.sh"), 0o755);
  await git(work, "add", "shared.txt", "new-exec.sh");

  await assert.rejects(
    runSignedCommit(["--repo", "owner/repo", "--branch", "feature"], { principalType: "user" }),
    (error: unknown) =>
      /cannot safely publish/u.test(String((error as { stderr?: string }).stderr)),
  );
  assert.equal(await git(remote, "rev-parse", "feature"), featureHead);
  assert.equal(
    (await readRequests()).filter((r) => r.method === "POST" || r.method === "PATCH").length,
    0,
  );

  await git(work, "reset", "--quiet", "HEAD", "new-exec.sh");
  await rm(join(work, "new-exec.sh"));

  await writeFile(log, "");
  await assert.rejects(
    runSignedCommit(["--repo", "owner/repo", "--branch", "feature"], {
      principalType: "app",
      verified: false,
    }),
    (error: unknown) =>
      /did not verify commit/u.test(String((error as { stderr?: string }).stderr)),
  );
  assert.equal(await git(remote, "rev-parse", "feature"), featureHead);
  assert.equal((await readRequests()).filter((r) => r.method === "PATCH").length, 0);

  const other = join(dir, "other");
  await git(dir, "clone", "--quiet", "--branch", "feature", `file://${remote}`, other);
  await writeFile(join(other, "extra.txt"), "remote moved\n");
  await git(other, "add", "extra.txt");
  await git(other, "commit", "--quiet", "-m", "concurrent push");
  await git(other, "push", "--quiet", "origin", "feature");
  const movedHead = await git(remote, "rev-parse", "feature");

  await writeFile(log, "");
  await assert.rejects(
    runSignedCommit(["--repo", "owner/repo", "--branch", "feature"], { principalType: "app" }),
    (error: unknown) =>
      /does not match remote feature/u.test(String((error as { stderr?: string }).stderr)),
  );
  assert.equal(await git(remote, "rev-parse", "feature"), movedHead);
  assert.equal(
    (await readRequests()).filter((r) => r.method === "POST" || r.method === "PATCH").length,
    0,
  );
});

async function git(cwd: string, ...args: string[]) {
  return (await execFileAsync("git", args, { cwd, env: ENV })).stdout.trim();
}

async function readRequests(): Promise<LoggedRequest[]> {
  const text = await readFile(log, "utf8");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedRequest);
}

async function runSignedCommit(
  args: string[],
  options: { cwd?: string; principalType?: "app" | "user"; verified?: boolean } = {},
) {
  const env: NodeJS.ProcessEnv = {
    ...ENV,
    GH_TOKEN: "not-used",
    NODE_OPTIONS: `--require=${preload}`,
    FAKE_REMOTE: remote,
    FAKE_LOG: log,
  };
  if (options.principalType) env.EVE_GITHUB_PRINCIPAL_TYPE = options.principalType;
  if (options.verified === false) env.FAKE_VERIFIED = "false";
  return execFileAsync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? work,
    env,
  });
}
