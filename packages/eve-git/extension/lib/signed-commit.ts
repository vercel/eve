export const GH_SIGNED_COMMIT_VERSION = "6";

export const GH_SIGNED_COMMIT_SOURCE = String.raw`#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

const args = process.argv.slice(2);
const options = { base: undefined, body: undefined, merge: undefined };
for (let i = 0; i < args.length; i += 1) {
  const value = args[i];
  if (value === "--repo") options.repo = args[++i];
  else if (value === "--branch") options.branch = args[++i];
  else if (value === "--base") options.base = args[++i];
  else if (value === "--merge") options.merge = args[++i];
  else if (value === "-m") options.message = args[++i];
  else if (value === "-b") options.body = args[++i];
  else fail("unknown argument: " + value);
}
if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(options.repo || "")) fail("--repo owner/name is required");
if (!options.branch) fail("--branch is required");
if (options.merge !== undefined && !options.merge) fail("--merge ref is required");
if (!process.env.GH_TOKEN) fail('GH_TOKEN is not set; invoke the configured authenticated gh tool with command "gh-signed-commit --repo owner/name --branch branch -m headline", repository "owner/name", a description of the intended commit, and workingDirectory set to the repository. Use the same repository for --repo and repository; the tool supplies the credential lease.');

const [owner, repo] = options.repo.split("/");
const api = "https://api.github.com";
const headers = {
  Accept: "application/vnd.github+json",
  Authorization: "Bearer " + process.env.GH_TOKEN,
  "Content-Type": "application/json",
  "X-GitHub-Api-Version": "2022-11-28",
};

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));

async function main() {
  const inRepo = isGitRepository();
  const mergeHead = inRepo ? readMergeHead() : null;
  if (!options.merge && !mergeHead && !options.message) fail("-m headline is required");
  if (inRepo) ensureNoUnstagedTrackedChanges();
  if (mergeHead) return await publishLocalMerge(mergeHead);
  if (options.merge) return await publishServerMerge(inRepo);

  const changes = stagedChanges("HEAD");
  if (changes.additions.length === 0 && changes.deletions.length === 0) {
    throw new Error("no staged changes; stage files with git add before running gh-signed-commit");
  }
  let head = await branchHead(options.branch);
  if (head === null) {
    const base = options.base || (await request("GET", "/repos/" + owner + "/" + repo)).default_branch;
    const baseHead = await branchHead(base);
    if (baseHead === null) throw new Error("base ref not found: " + base);
    await request("POST", "/repos/" + owner + "/" + repo + "/git/refs", {
      ref: "refs/heads/" + options.branch,
      sha: baseHead,
    });
    head = baseHead;
  }

  const oid = await createCommitOnBranch(head, commitMessage(options.message, options.body), changes);
  syncStagedCheckout(oid, git("write-tree").toString().trim(), false);
  process.stdout.write(oid + "\n");
}

async function createCommitOnBranch(expectedHeadOid, message, changes) {
  const query = "mutation CreateCommitOnBranch($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid url } } }";
  const response = await fetch(api + "/graphql", {
    method: "POST",
    headers,
    body: JSON.stringify({
      query,
      variables: {
        input: {
          branch: { repositoryNameWithOwner: options.repo, branchName: options.branch },
          expectedHeadOid,
          message,
          fileChanges: changes,
        },
      },
    }),
  });
  const payload = await response.json();
  if (!response.ok || payload.errors?.length) {
    throw new Error("GitHub commit failed: " + (payload.errors?.map((item) => item.message).join("; ") || response.status));
  }
  const oid = payload.data?.createCommitOnBranch?.commit?.oid;
  if (!oid) throw new Error("GitHub commit returned no oid");
  return oid;
}

async function publishServerMerge(inRepo) {
  if (inRepo) assertGitQuiet(["diff", "--cached", "--quiet"], "staged changes would be overwritten; commit or unstage them before running --merge");
  const head = await branchHead(options.branch);
  if (head === null) throw new Error("branch not found: " + options.branch);
  const localHead = inRepo ? tryRevParse("HEAD") : null;
  const headline = options.message || "Merge " + options.merge + " into " + options.branch;
  const oid = await mergeBranchOnGitHub(options.merge, options.body ? headline + "\n\n" + options.body : options.message);
  if (oid === null) {
    process.stdout.write(head + "\n");
    return;
  }
  if (inRepo && localHead === head) {
    try {
      const shallow = git("rev-parse", "--is-shallow-repository").toString().trim() === "true";
      git("fetch", ...(shallow ? ["--depth", "2"] : []), "origin", options.branch);
      if (git("rev-parse", "FETCH_HEAD").toString().trim() === oid) {
        git("read-tree", "-m", "-u", "HEAD", "FETCH_HEAD");
        git("reset", "--soft", "FETCH_HEAD");
      }
    } catch (error) {
      throw new Error("GitHub published merge " + oid + " on " + options.branch + ", but the local checkout was not synced: " + (error instanceof Error ? error.message : String(error)));
    }
  }
  process.stdout.write(oid + "\n");
}

async function publishLocalMerge(mergeHead) {
  if (options.merge && tryRevParse(options.merge + "^{commit}") !== mergeHead) {
    throw new Error("--merge " + options.merge + " does not match active MERGE_HEAD " + mergeHead);
  }
  const head = git("rev-parse", "HEAD").toString().trim();
  const remoteHead = await branchHead(options.branch);
  if (remoteHead !== head) {
    throw new Error("local HEAD (" + head + ") does not match remote " + options.branch + " (" + (remoteHead || "missing") + "); fetch and re-merge from the latest remote branch");
  }
  const remoteMerge = await fetch(api + "/repos/" + owner + "/" + repo + "/commits/" + mergeHead, { headers });
  if (!remoteMerge.ok) {
    throw new Error("merge head " + mergeHead + " is not on GitHub (" + remoteMerge.status + "); push it before publishing the merge");
  }
  const label = options.merge || mergeHead.slice(0, 7);
  const headline = options.message || readMergeHeadline() || "Merge " + label + " into " + options.branch;
  const stagedTree = git("write-tree").toString().trim();

  let restore = [];
  let mergeParent = head;
  if (tryMergeTree(head, mergeHead) === null) {
    const mergeBase = findMergeBase(head, mergeHead);
    const theirs = diffNameOnly(mergeBase, mergeHead);
    const overlap = diffNameOnly(mergeBase, head).filter((path) =>
      theirs.some((other) => other === path || other.startsWith(path + "/") || path.startsWith(other + "/")),
    );
    if (overlap.length > 0) {
      restore = rawDiffEntriesBetween(head, mergeBase, overlap);
      mergeParent = localCommit(treeWith(head, restore), head);
    }
  }
  const prep = changesFromRawEntries(restore, (entry) => git("cat-file", "blob", entry.newSha));
  const expectedTree = tryMergeTree(mergeParent, mergeHead);
  if (expectedTree === null) {
    throw new Error("cannot publish this merge with signed commits: GitHub's merge would still conflict after restoring the overlapping paths. Ask a person to push the merge with a signing key. Your staged resolution is preserved.");
  }
  stagedChanges(expectedTree);

  let prepOid = null;
  let oid;
  try {
    if (restore.length > 0) {
      const trailers = (options.body || "").split(/\r?\n/).filter((line) => /^(?:Signed-off-by|Co-authored-by): \S/i.test(line)).join("\n");
      prepOid = await createCommitOnBranch(head, commitMessage("Prepare merge of " + label + " into " + options.branch, trailers), prep);
    }
    const mergeOid = await mergeBranchOnGitHub(mergeHead, options.body ? headline + "\n\n" + options.body : headline);
    if (mergeOid === null) throw new Error("GitHub reported " + options.branch + " already contains " + label);
    git("fetch", "origin", options.branch);
    const fetched = git("rev-parse", "FETCH_HEAD", "FETCH_HEAD^1", "FETCH_HEAD^{tree}").toString().trim().split("\n");
    if (fetched[0] !== mergeOid || fetched[1] !== (prepOid || head) || fetched[2] !== expectedTree) {
      throw new Error("GitHub's merge " + mergeOid + " is not the expected merge of " + (prepOid || head));
    }
    const resolve = stagedChanges("FETCH_HEAD");
    const resolved = resolve.additions.length > 0 || resolve.deletions.length > 0;
    oid = resolved ? await createCommitOnBranch(mergeOid, commitMessage(prepOid ? headline + " (resolve conflicts)" : headline, options.body), resolve) : mergeOid;
  } catch (error) {
    throw new Error(afterPartialMerge(error, head, prepOid, mergeHead, headline));
  }
  syncStagedCheckout(oid, stagedTree, true);
  process.stdout.write(oid + "\n");
}

function afterPartialMerge(error, head, prepOid, mergeHead, headline) {
  const reason = error instanceof Error ? error.message : String(error);
  let tip;
  try {
    git("fetch", "origin", options.branch);
    tip = git("rev-parse", "FETCH_HEAD").toString().trim();
  } catch {
    return reason + ". Could not read " + options.branch + " afterwards; inspect it before continuing.";
  }
  const sync = "Run git fetch origin " + options.branch + " and git update-ref HEAD FETCH_HEAD";
  if (tip === head) return reason;
  if (tip === prepOid) {
    return reason + ". " + options.branch + " now ends at prep commit " + prepOid + ", which restores the overlapping paths to the merge base. " + sync + ", then rerun this command to finish the merge.";
  }
  const parents = tryRevParse(tip + "^1") + " " + tryRevParse(tip + "^2");
  if (parents === (prepOid || head) + " " + mergeHead) {
    return reason + ". " + options.branch + " now ends at merge " + tip + " without your resolution. " + sync + " and git merge --quit, then rerun gh-signed-commit --repo " + options.repo + " --branch " + options.branch + " -m " + JSON.stringify(headline) + " to publish the staged resolution.";
  }
  return reason + ". " + options.branch + " now ends at " + tip + ", which includes commits this command did not write. Fetch it and redo the resolution on top of it; do not publish the staged resolution as is.";
}

async function mergeBranchOnGitHub(head, commitMessage) {
  const body = { base: options.branch, head };
  if (commitMessage) body.commit_message = commitMessage;
  const response = await fetch(api + "/repos/" + owner + "/" + repo + "/merges", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (response.status === 409) {
    throw new Error("merge conflict merging " + head + " into " + options.branch + "; resolve locally with git merge " + head + ", stage resolved files with git add, and run gh-signed-commit --repo " + options.repo + " --branch " + options.branch);
  }
  if (!response.ok) throw new Error("GitHub merge failed: " + (payload.message || response.status) + "; --merge takes a branch name or commit SHA that exists on GitHub, such as main rather than origin/main");
  if (!payload.sha) throw new Error("GitHub merge returned no sha");
  if (payload.commit?.verification && payload.commit.verification.verified !== true) {
    throw new Error("GitHub did not verify merge commit " + payload.sha + " (" + (payload.commit.verification.reason || "unverified") + ")");
  }
  return payload.sha;
}

function commitMessage(headline, body) {
  return body ? { headline, body } : { headline };
}

function syncStagedCheckout(oid, expectedTree, clearMerge) {
  git("fetch", "origin", options.branch);
  if (git("rev-parse", "FETCH_HEAD^{tree}").toString().trim() !== expectedTree) {
    throw new Error("GitHub created commit " + oid + " on " + options.branch + ", but its tree differs from the staged tree, so the checkout was left unchanged. The local HEAD may not match the remote branch, or GitHub did not keep a file mode. Inspect git diff --cached FETCH_HEAD before you continue.");
  }
  if (clearMerge) {
    for (const name of ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE"]) {
      fs.rmSync(git("rev-parse", "--git-path", name).toString().trim(), { force: true });
    }
  }
  git("reset", "--soft", "FETCH_HEAD");
}

function ensureNoUnstagedTrackedChanges() {
  if (git("ls-files", "-u", "-z").length > 0) {
    throw new Error("unresolved merge conflicts remain; resolve conflicts and stage them with git add before running gh-signed-commit");
  }
  assertGitQuiet(["diff", "--quiet"], "unstaged tracked changes would be unsafe; preserve them and use a clean worktree, or stage only changes authorized for this commit. Do not stash, revert, or overwrite unrelated user changes without explicit authorization.");
}

function assertGitQuiet(values, message) {
  try {
    execFileSync("git", values, { stdio: "ignore" });
  } catch (error) {
    if (error && error.status === 1) throw new Error(message);
    throw error;
  }
}

function stagedChanges(baseRef) {
  return changesFromRawEntries(parseRawDiff(git("diff", "--cached", "--no-renames", "--raw", "--no-abbrev", "-z", baseRef)), (entry) => git("show", ":0:" + entry.path));
}

function changesFromRawEntries(entries, readContents) {
  const additions = [];
  const deletions = [];
  for (const entry of entries) {
    if (entry.status === "A" || entry.status === "M" || entry.status === "T") {
      const addsRegularFile = entry.oldMode === "000000" && entry.newMode === "100644";
      const keepsRegularMode = entry.oldMode === entry.newMode && (entry.newMode === "100644" || entry.newMode === "100755");
      if (!addsRegularFile && !keepsRegularMode) {
        throw new Error("cannot safely publish " + JSON.stringify(entry.path) + " (mode " + entry.oldMode + " -> " + entry.newMode + "); gh-signed-commit adds non-executable regular files and edits regular files without changing their mode. Use native git commit -S with a configured signing key and git push for new executable files, symlinks, submodules, or mode changes. Without a signing key, ask a person to make this change instead of publishing it another way. Your staged changes are preserved.");
      }
      additions.push({ path: entry.path, contents: readContents(entry).toString("base64") });
    } else if (entry.status === "D") deletions.push({ path: entry.path });
    else if (entry.status === "U") throw new Error("unmerged path: " + entry.path);
    else throw new Error("unsupported staged status " + entry.status + " for " + entry.path);
  }
  return { additions, deletions };
}

function rawDiffEntriesBetween(fromRef, toRef, paths) {
  return parseRawDiff(git("--literal-pathspecs", "diff", "--no-renames", "--raw", "--no-abbrev", "-z", fromRef, toRef, "--", ...paths));
}

function parseRawDiff(output) {
  const tokens = output.toString().split("\0").filter(Boolean);
  const entries = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const [oldMode, newMode, , newSha, status] = tokens[index].slice(1).split(" ");
    const path = tokens[index + 1];
    if (!status || !path) throw new Error("unexpected staged diff output");
    entries.push({ oldMode, newMode, newSha, status, path });
  }
  return entries;
}

function treeWith(base, entries) {
  const env = { ...process.env, GIT_INDEX_FILE: git("rev-parse", "--git-path", "gh-signed-commit-index").toString().trim() };
  const input = entries.map((entry) => (entry.status === "D" ? "0 " + "0".repeat(40) : entry.newMode + " " + entry.newSha) + "\t" + entry.path + "\0").join("");
  try {
    execFileSync("git", ["read-tree", base], { env, stdio: ["ignore", "ignore", "inherit"] });
    execFileSync("git", ["update-index", "-z", "--index-info"], { env, input, stdio: ["pipe", "ignore", "inherit"] });
    return execFileSync("git", ["write-tree"], { env, stdio: ["ignore", "pipe", "inherit"] }).toString().trim();
  } finally {
    fs.rmSync(env.GIT_INDEX_FILE, { force: true });
  }
}

function localCommit(tree, parent) {
  const identity = { GIT_AUTHOR_NAME: "gh-signed-commit", GIT_AUTHOR_EMAIL: "gh-signed-commit@localhost", GIT_COMMITTER_NAME: "gh-signed-commit", GIT_COMMITTER_EMAIL: "gh-signed-commit@localhost" };
  return execFileSync("git", ["commit-tree", "--no-gpg-sign", tree, "-p", parent, "-m", "prepare merge"], { env: { ...process.env, ...identity }, stdio: ["ignore", "pipe", "inherit"] }).toString().trim();
}

function diffNameOnly(fromRef, toRef) {
  return git("diff", "--no-renames", "--name-only", "-z", fromRef, toRef).toString().split("\0").filter(Boolean);
}

function findMergeBase(left, right) {
  try {
    return git("merge-base", left, right).toString().trim();
  } catch {
    throw new Error("could not find merge-base between " + left + " and " + right + "; fetch shared history before publishing a merge");
  }
}

function tryMergeTree(left, right) {
  try {
    return execFileSync("git", ["merge-tree", "--write-tree", left, right], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: Infinity }).toString().split("\n")[0].trim();
  } catch (error) {
    if (error && error.status === 1) return null;
    throw error;
  }
}

function isGitRepository() {
  try {
    return execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() === "true";
  } catch {
    return false;
  }
}

function tryRevParse(ref) {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "-q", ref], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() || null;
  } catch {
    return null;
  }
}

function readMergeHead() {
  const file = git("rev-parse", "--git-path", "MERGE_HEAD").toString().trim();
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 1) throw new Error("octopus merges with multiple MERGE_HEAD entries are not supported");
  return lines[0] || null;
}

function readMergeHeadline() {
  const file = git("rev-parse", "--git-path", "MERGE_MSG").toString().trim();
  if (!fs.existsSync(file)) return "";
  return fs.readFileSync(file, "utf8").split(/\r?\n/).find((line) => line.trim() && !line.startsWith("#"))?.trim() || "";
}

async function branchHead(branch) {
  const response = await fetch(api + "/repos/" + owner + "/" + repo + "/git/ref/" + encodeURIComponent("heads/" + branch), { headers });
  if (response.status === 404) return null;
  const payload = await response.json();
  if (!response.ok) throw new Error("GitHub ref lookup failed: " + response.status);
  return payload.object.sha;
}

async function request(method, path, body) {
  const response = await fetch(api + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const payload = await response.json();
  if (!response.ok) throw new Error("GitHub " + method + " " + path + " failed: " + response.status);
  return payload;
}

function git(...values) {
  return execFileSync("git", values, { stdio: ["ignore", "pipe", "inherit"], maxBuffer: Infinity });
}

function fail(message) {
  process.stderr.write("gh-signed-commit: " + message + "\n");
  process.exit(1);
}
`;
