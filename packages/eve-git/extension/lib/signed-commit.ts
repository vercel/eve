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
  if (options.merge && !mergeHead) {
    await publishServerMerge(inRepo);
    return;
  }
  if (mergeHead) {
    await publishLocalMerge(mergeHead);
    return;
  }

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

  const message = { headline: options.message };
  if (options.body) message.body = options.body;
  const oid = await createCommitOnBranch(head, message, changes);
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
  if (inRepo) ensureNoStagedChanges();
  const head = await branchHead(options.branch);
  if (head === null) throw new Error("branch not found: " + options.branch);
  const localHead = inRepo ? tryRevParse("HEAD") : null;
  const headline = options.message || "Merge " + options.merge + " into " + options.branch;
  const commitMessage = options.body ? headline + "\n\n" + options.body : options.message;
  const oid = await mergeBranchOnGitHub(options.branch, options.merge, commitMessage);
  if (oid === null) {
    process.stdout.write(head + "\n");
    return;
  }
  if (inRepo && localHead === head) {
    const shallow = git("rev-parse", "--is-shallow-repository").toString().trim() === "true";
    if (shallow) git("fetch", "--depth", "1", "origin", options.branch);
    else git("fetch", "origin", options.branch);
    if (git("rev-parse", "FETCH_HEAD").toString().trim() === oid) {
      git("read-tree", "-m", "-u", "HEAD", "FETCH_HEAD");
      git("reset", "--soft", "FETCH_HEAD");
    }
  }
  process.stdout.write(oid + "\n");
}

async function publishLocalMerge(mergeHead) {
  if (git("ls-files", "-u", "-z").length > 0) {
    throw new Error("unresolved merge conflicts remain; resolve conflicts and stage them with git add before running gh-signed-commit");
  }
  if (options.merge) {
    const resolved = tryRevParse(options.merge + "^{commit}");
    if (resolved !== mergeHead) {
      throw new Error("--merge " + options.merge + " does not match active MERGE_HEAD " + mergeHead);
    }
  }
  const localHead = git("rev-parse", "HEAD").toString().trim();
  const head = await branchHead(options.branch);
  if (head === null) throw new Error("branch not found: " + options.branch);
  if (head !== localHead) {
    throw new Error("local HEAD (" + localHead + ") does not match remote " + options.branch + " (" + head + "); fetch and re-merge from the latest remote branch");
  }
  const refLabel = options.merge || mergeHead.slice(0, 7);
  const headline = options.message || readMergeHeadline() || ("Merge " + refLabel + " into " + options.branch);
  const fullMessage = options.body ? headline + "\n\n" + options.body : headline;
  const stagedTree = git("write-tree").toString().trim();
  const autoTree = tryMergeTree(head, mergeHead);

  let oid;
  if (autoTree === stagedTree) {
    oid = (await mergeBranchOnGitHub(options.branch, mergeHead, fullMessage)) || head;
  } else if (process.env.EVE_GITHUB_PRINCIPAL_TYPE === "app") {
    oid = await publishAppMergeCommit(head, mergeHead, fullMessage);
  } else {
    oid = await publishUserMergeCommits(head, mergeHead, autoTree, stagedTree, headline, fullMessage, refLabel);
  }

  syncStagedCheckout(oid, stagedTree, true);
  process.stdout.write(oid + "\n");
}

async function publishAppMergeCommit(head, mergeHead, fullMessage) {
  const headDiff = rawDiffEntries("HEAD", true);
  const mergeDiff = rawDiffEntries(mergeHead, true);
  const useMergeAsBase = mergeDiff.length <= headDiff.length;
  const baseParent = useMergeAsBase ? mergeHead : head;
  const baseDiff = useMergeAsBase ? mergeDiff : headDiff;
  const otherChanged = new Set((useMergeAsBase ? headDiff : mergeDiff).map((entry) => entry.path));

  let treeSha = git("rev-parse", baseParent + "^{tree}").toString().trim();
  if (baseDiff.length > 0) {
    const treeEntries = [];
    for (const entry of baseDiff) {
      if (entry.status === "D") {
        treeEntries.push({
          path: entry.path,
          mode: entry.oldMode,
          type: entry.oldMode === "160000" ? "commit" : "blob",
          sha: null,
        });
      } else if (entry.status === "A" || entry.status === "M" || entry.status === "T") {
        if (entry.newMode === "160000") {
          treeEntries.push({ path: entry.path, mode: "160000", type: "commit", sha: entry.newSha });
        } else {
          let sha = entry.newSha;
          if (entry.oldSha !== entry.newSha && otherChanged.has(entry.path)) {
            const blob = await request("POST", "/repos/" + owner + "/" + repo + "/git/blobs", {
              content: git("cat-file", "blob", entry.newSha).toString("base64"),
              encoding: "base64",
            });
            sha = blob.sha;
          }
          treeEntries.push({ path: entry.path, mode: entry.newMode, type: "blob", sha });
        }
      } else {
        throw new Error("unsupported staged status " + entry.status + " for " + entry.path);
      }
    }
    const createdTree = await request("POST", "/repos/" + owner + "/" + repo + "/git/trees", {
      base_tree: treeSha,
      tree: treeEntries,
    });
    treeSha = createdTree.sha;
  }

  const commit = await request("POST", "/repos/" + owner + "/" + repo + "/git/commits", {
    message: fullMessage,
    tree: treeSha,
    parents: [head, mergeHead],
  });
  verifySignature(commit.verification, commit.sha);
  await request("PATCH", "/repos/" + owner + "/" + repo + "/git/refs/" + encodeRef("heads/" + options.branch), {
    sha: commit.sha,
    force: false,
  });
  return commit.sha;
}

async function publishUserMergeCommits(head, mergeHead, autoTree, stagedTree, headline, fullMessage, refLabel) {
  let prepChanges = { additions: [], deletions: [] };
  if (autoTree === null) {
    const mergeBase = findMergeBase(head, mergeHead);
    const branchPaths = diffNameOnly(mergeBase, head);
    const mergePaths = diffNameOnly(mergeBase, mergeHead);
    const mergeSet = new Set(mergePaths);
    const toRestore = new Set(
      branchPaths.filter(
        (path) => mergeSet.has(path) || mergePaths.some((other) => other.startsWith(path + "/") || path.startsWith(other + "/")),
      ),
    );
    const renameTokens = git("diff", "--diff-filter=R", "--raw", "-z", mergeBase, head).toString().split("\0").filter(Boolean);
    for (let index = 0; index < renameTokens.length; index += 3) {
      const src = renameTokens[index + 1];
      const dst = renameTokens[index + 2];
      if (src && dst && toRestore.has(src)) toRestore.add(dst);
    }
    const restorePaths = toRestore.size > 0 ? [...toRestore] : branchPaths;
    if (restorePaths.length > 0) {
      prepChanges = changesFromRawEntries(
        rawDiffEntriesBetween(head, mergeBase, restorePaths),
        (entry) => git("cat-file", "blob", entry.newSha),
      );
    }
    prevalidateUserResolutionModes(head, mergeHead, toRestore, mergeSet);
  } else {
    stagedChanges(autoTree);
  }

  const hasPrep = prepChanges.additions.length > 0 || prepChanges.deletions.length > 0;
  if (hasPrep) {
    const trailers = extractTrailers(options.body);
    const prepMessage = { headline: "Prepare merge of " + refLabel + " into " + options.branch };
    if (trailers) prepMessage.body = trailers;
    await createCommitOnBranch(head, prepMessage, prepChanges);
  }

  const mergeOid = await mergeBranchOnGitHub(options.branch, mergeHead, fullMessage);
  if (mergeOid === null) {
    throw new Error("GitHub reported " + options.branch + " already contains " + refLabel + " during merge resolution");
  }

  git("fetch", "origin", options.branch);
  if (git("rev-parse", "FETCH_HEAD").toString().trim() !== mergeOid) {
    throw new Error("remote branch " + options.branch + " moved after merge commit " + mergeOid + "; inspect the remote branch before continuing");
  }
  if (git("rev-parse", "FETCH_HEAD^{tree}").toString().trim() === stagedTree) return mergeOid;

  const resolveChanges = stagedChanges("FETCH_HEAD");
  const resolveMessage = { headline: hasPrep ? headline + " (resolve conflicts)" : headline };
  if (options.body) resolveMessage.body = options.body;
  return await createCommitOnBranch(mergeOid, resolveMessage, resolveChanges);
}

function prevalidateUserResolutionModes(head, mergeHead, toRestore, mergeSet) {
  const vsHead = new Map(rawDiffEntries(head, true).map((entry) => [entry.path, entry]));
  const vsMerge = new Map(rawDiffEntries(mergeHead, true).map((entry) => [entry.path, entry]));
  for (const [path, mergeEntry] of vsMerge) {
    const headEntry = vsHead.get(path);
    if (!headEntry && !toRestore.has(path)) continue;
    if (mergeEntry.status === "D") continue;
    const expectedOldMode = toRestore.has(path) || mergeSet.has(path) ? mergeEntry.oldMode : headEntry.oldMode;
    assertSupportedMode(path, expectedOldMode, mergeEntry.newMode);
  }
}

async function mergeBranchOnGitHub(base, head, commitMessage) {
  const body = { base, head };
  if (commitMessage) body.commit_message = commitMessage;
  const response = await fetch(api + "/repos/" + owner + "/" + repo + "/merges", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (response.status === 409) {
    throw new Error("merge conflict merging " + head + " into " + base + "; resolve locally with git merge " + head + ", stage resolved files with git add, and run gh-signed-commit --repo " + options.repo + " --branch " + base);
  }
  if (!response.ok) {
    throw new Error("GitHub merge failed: " + (payload.message || response.status));
  }
  if (!payload.sha) throw new Error("GitHub merge returned no sha");
  verifySignature(payload.commit?.verification, payload.sha);
  return payload.sha;
}

function syncStagedCheckout(oid, expectedTree, clearMerge) {
  git("fetch", "origin", options.branch);
  if (git("rev-parse", "FETCH_HEAD^{tree}").toString().trim() !== expectedTree) {
    throw new Error("GitHub created commit " + oid + " on " + options.branch + ", but its tree differs from the staged tree, so the checkout was left unchanged. The local HEAD may not match the remote branch, or GitHub did not keep a file mode. Inspect git diff --cached FETCH_HEAD before you continue.");
  }
  if (clearMerge) clearMergeState();
  git("reset", "--soft", "FETCH_HEAD");
}

function clearMergeState() {
  for (const name of ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE"]) {
    const file = git("rev-parse", "--git-path", name).toString().trim();
    if (fs.existsSync(file)) fs.rmSync(file);
  }
}

function ensureNoUnstagedTrackedChanges() {
  if (git("ls-files", "-u", "-z").length > 0) {
    throw new Error("unresolved merge conflicts remain; resolve conflicts and stage them with git add before running gh-signed-commit");
  }
  try {
    execFileSync("git", ["diff", "--quiet"], { stdio: "ignore" });
  } catch (error) {
    if (error && error.status === 1) {
      throw new Error("unstaged tracked changes would be unsafe; preserve them and use a clean worktree, or stage only changes authorized for this commit. Do not stash, revert, or overwrite unrelated user changes without explicit authorization.");
    }
    throw error;
  }
}

function ensureNoStagedChanges() {
  try {
    execFileSync("git", ["diff", "--cached", "--quiet"], { stdio: "ignore" });
  } catch (error) {
    if (error && error.status === 1) {
      throw new Error("staged changes would be overwritten; commit or unstage them before running --merge");
    }
    throw error;
  }
}

function stagedChanges(baseRef) {
  return changesFromRawEntries(rawDiffEntries(baseRef, true), (entry) => git("show", ":0:" + entry.path));
}

function changesFromRawEntries(entries, readContents) {
  const additions = [];
  const deletions = [];
  for (const entry of entries) {
    if (entry.status === "A" || entry.status === "M" || entry.status === "T") {
      assertSupportedMode(entry.path, entry.oldMode, entry.newMode);
      additions.push({ path: entry.path, contents: readContents(entry).toString("base64") });
    } else if (entry.status === "D") deletions.push({ path: entry.path });
    else if (entry.status === "U") throw new Error("unmerged path: " + entry.path);
    else throw new Error("unsupported staged status " + entry.status + " for " + entry.path);
  }
  return { additions, deletions };
}

function assertSupportedMode(path, oldMode, newMode) {
  const addsRegularFile = oldMode === "000000" && newMode === "100644";
  const keepsRegularMode = oldMode === newMode && (newMode === "100644" || newMode === "100755");
  if (!addsRegularFile && !keepsRegularMode) {
    throw new Error("cannot safely publish " + JSON.stringify(path) + " (mode " + oldMode + " -> " + newMode + "); gh-signed-commit adds non-executable regular files and edits regular files without changing their mode. Use native git commit -S with a configured signing key and git push for new executable files, symlinks, submodules, or mode changes. Without a signing key, ask a person to make this change instead of publishing it another way. Your staged changes are preserved.");
  }
}

function rawDiffEntries(baseRef, cached) {
  const output = cached
    ? git("diff", "--cached", "--no-renames", "--raw", "--no-abbrev", "-z", baseRef)
    : git("diff", "--no-renames", "--raw", "--no-abbrev", "-z", baseRef);
  return parseRawDiff(output);
}

function rawDiffEntriesBetween(fromRef, toRef, paths) {
  const output = git("--literal-pathspecs", "diff", "--no-renames", "--raw", "--no-abbrev", "-z", fromRef, toRef, "--", ...paths);
  return parseRawDiff(output);
}

function parseRawDiff(output) {
  const tokens = output.toString().split("\0").filter(Boolean);
  const entries = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const [oldMode, newMode, oldSha, newSha, status] = tokens[index].slice(1).split(" ");
    const path = tokens[index + 1];
    if (!status || !path) throw new Error("unexpected staged diff output");
    entries.push({ oldMode, newMode, oldSha, newSha, status, path });
  }
  return entries;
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
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { stdio: "ignore" });
    return true;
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
  if (lines.length === 0) return null;
  if (lines.length > 1) throw new Error("octopus merges with multiple MERGE_HEAD entries are not supported");
  return lines[0];
}

function readMergeHeadline() {
  const file = git("rev-parse", "--git-path", "MERGE_MSG").toString().trim();
  if (!fs.existsSync(file)) return "";
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  return lines.find((line) => line.trim() && !line.startsWith("#"))?.trim() || "";
}

function extractTrailers(body) {
  if (!body) return "";
  const trimmed = body.trimEnd();
  if (!trimmed) return "";
  const trailerLine = /^[A-Za-z0-9][A-Za-z0-9-]*: \S/;
  const paragraphs = trimmed.split(/\r?\n[ \t]*\r?\n/);
  const last = paragraphs[paragraphs.length - 1].split(/\r?\n/).filter((line) => line.trim());
  if (last.length > 0 && last.every((line) => trailerLine.test(line))) return last.join("\n");
  return trimmed.split(/\r?\n/).filter((line) => /^(?:Signed-off-by|Co-authored-by): \S/i.test(line)).join("\n");
}

function verifySignature(verification, oid) {
  if (verification && verification.verified !== true) {
    throw new Error("GitHub did not verify commit " + oid + " (" + (verification.reason || "unverified") + ")");
  }
}

function encodeRef(ref) {
  return ref.split("/").map(encodeURIComponent).join("/");
}

async function branchHead(branch) {
  const response = await fetch(api + "/repos/" + owner + "/" + repo + "/git/ref/" + encodeRef("heads/" + branch), { headers });
  if (response.status === 404) return null;
  const payload = await response.json();
  if (!response.ok) throw new Error("GitHub ref lookup failed: " + response.status);
  return payload.object.sha;
}

async function request(method, path, body) {
  const response = await fetch(api + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const payload = await response.json();
  if (!response.ok) throw new Error("GitHub " + method + " " + path + " failed: " + (payload.message || response.status));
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
