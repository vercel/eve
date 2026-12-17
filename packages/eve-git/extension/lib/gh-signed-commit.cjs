#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");

const ZERO_OID = "0".repeat(40);
const MAX_PUSH_BRANCHES = 20;
const MAX_REPLAY_COMMITS = 100;
const TRAILER_LINE = /^[A-Za-z0-9][A-Za-z0-9-]*: \S/;

const args = process.argv.slice(2);
const options = {
  base: undefined,
  body: undefined,
  branches: [],
  leaseAll: false,
  leases: new Map(),
  merge: undefined,
  push: false,
};
for (let i = 0; i < args.length; i += 1) {
  const value = args[i];
  if (value === "--repo") options.repo = args[++i];
  else if (value === "--branch") {
    const branch = args[++i];
    if (!branch) fail("--branch is required");
    options.branches.push(branch);
  } else if (value === "--base") options.base = args[++i];
  else if (value === "--merge") options.merge = args[++i];
  else if (value === "--push") options.push = true;
  else if (value === "--force-with-lease") options.leaseAll = true;
  else if (value.startsWith("--force-with-lease=")) {
    const spec = value.slice("--force-with-lease=".length);
    if (!spec) {
      options.leaseAll = true;
    } else {
      const colon = spec.indexOf(":");
      const branch = colon === -1 ? spec : spec.slice(0, colon);
      const expect = colon === -1 ? undefined : spec.slice(colon + 1);
      if (!branch) fail("invalid --force-with-lease argument: " + value);
      if (options.leases.has(branch)) fail("duplicate --force-with-lease for " + branch);
      options.leases.set(branch, expect);
    }
  } else if (value === "-m") options.message = args[++i];
  else if (value === "-b") options.body = args[++i];
  else fail("unknown argument: " + value);
}
if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(options.repo || ""))
  fail("--repo owner/name is required");
if (options.branches.length === 0) fail("--branch is required");
if (!options.push && options.branches.length > 1) fail("multiple --branch flags require --push");
if (!options.push && (options.leaseAll || options.leases.size > 0))
  fail("--force-with-lease requires --push");
if (options.push && (options.merge !== undefined || options.base !== undefined || options.message))
  fail("--push cannot be combined with --merge, --base, or -m");
options.branch = options.branches[0];
if (options.merge !== undefined && !options.merge) fail("--merge ref is required");
if (!process.env.GH_TOKEN)
  fail(
    'GH_TOKEN is not set; invoke the configured authenticated gh tool with command "gh-signed-commit --repo owner/name --branch branch -m headline", repository "owner/name", a description of the intended commit, and workingDirectory set to the repository. Use the same repository for --repo and repository; the tool supplies the credential lease.',
  );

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
  if (options.push) {
    if (!inRepo) throw new Error("--push must run inside a git repository");
    if (mergeHead) throw new Error("cannot run --push while a merge is in progress");
    return await publishLocalPush();
  }
  if (!options.merge && !mergeHead && !options.message) fail("-m headline is required");
  if (inRepo) ensureNoUnstagedTrackedChanges();
  if (mergeHead) return await publishLocalMerge(mergeHead);
  if (options.merge) return await publishServerMerge(inRepo);

  const changes = stagedChanges("HEAD");
  if (changes.additions.length === 0 && changes.deletions.length === 0) {
    throw new Error("no staged changes; stage files with git add before running gh-signed-commit");
  }
  const resolved = await resolveBranchAndBase(options.branch, options.base);
  let head = resolved.branchHead;
  if (head === null) {
    if (resolved.baseHead === null) {
      throw new Error("base ref not found: " + (resolved.baseName || options.base || "default"));
    }
    await request("POST", "/repos/" + owner + "/" + repo + "/git/refs", {
      ref: "refs/heads/" + options.branch,
      sha: resolved.baseHead,
    });
    head = resolved.baseHead;
  }

  const oid = await createCommitOnBranch(
    options.branch,
    head,
    commitMessage(options.message, options.body),
    changes,
  );
  syncStagedCheckout(oid, git("write-tree").toString().trim());
  process.stdout.write(oid + "\n");
}

async function createCommitOnBranch(branchName, expectedHeadOid, message, changes) {
  const query =
    "mutation CreateCommitOnBranch($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid url } } }";
  const response = await fetch(api + "/graphql", {
    method: "POST",
    headers,
    body: JSON.stringify({
      query,
      variables: {
        input: {
          branch: { repositoryNameWithOwner: options.repo, branchName },
          expectedHeadOid,
          message,
          fileChanges: changes,
        },
      },
    }),
  });
  const payload = await response.json();
  if (!response.ok || payload.errors?.length) {
    throw new Error(
      "GitHub commit failed: " +
        (payload.errors?.map((item) => item.message).join("; ") || response.status),
    );
  }
  const oid = payload.data?.createCommitOnBranch?.commit?.oid;
  if (!oid) throw new Error("GitHub commit returned no oid");
  return oid;
}

async function publishServerMerge(inRepo) {
  if (inRepo)
    assertGitQuiet(
      ["diff", "--cached", "--quiet"],
      "staged changes would be overwritten; commit or unstage them before running --merge",
    );
  const head = await branchHead(options.branch);
  if (head === null) throw new Error("branch not found: " + options.branch);
  const localHead = inRepo ? tryRevParse("HEAD") : null;
  const headline = options.message || "Merge " + options.merge + " into " + options.branch;
  const oid = await mergeBranchOnGitHub(
    options.branch,
    options.merge,
    options.body ? headline + "\n\n" + options.body : options.message,
  );
  if (oid === null) {
    process.stdout.write(head + "\n");
    return;
  }
  if (inRepo && localHead === head) {
    try {
      const shallow = isShallowRepository();
      git("fetch", "--no-tags", ...(shallow ? ["--depth", "2"] : []), "origin", options.branch);
      if (git("rev-parse", "FETCH_HEAD").toString().trim() === oid) {
        git("read-tree", "-m", "-u", "HEAD", "FETCH_HEAD");
        git("reset", "--soft", "FETCH_HEAD");
      }
    } catch (error) {
      throw new Error(
        "GitHub published merge " +
          oid +
          " on " +
          options.branch +
          ", but the local checkout was not synced: " +
          (error instanceof Error ? error.message : String(error)),
      );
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
    throw new Error(
      "local HEAD (" +
        head +
        ") does not match remote " +
        options.branch +
        " (" +
        (remoteHead || "missing") +
        "); fetch and re-merge from the latest remote branch",
    );
  }
  const remoteMerge = await fetch(api + "/repos/" + owner + "/" + repo + "/commits/" + mergeHead, {
    headers,
  });
  if (!remoteMerge.ok) {
    throw new Error(
      "merge head " +
        mergeHead +
        " is not on GitHub (" +
        remoteMerge.status +
        "); push it before publishing the merge",
    );
  }
  const label = options.merge || mergeHead.slice(0, 7);
  const headline =
    options.message || readMergeHeadline() || "Merge " + label + " into " + options.branch;
  const stagedTree = git("write-tree").toString().trim();

  let restore = [];
  let mergeParent = head;
  if (tryMergeTree(head, mergeHead) === null) {
    const mergeBase = findMergeBase(head, mergeHead);
    const theirFiles = new Set(diffNameOnly(mergeBase, mergeHead));
    const theirDirs = new Set([...theirFiles].flatMap(ancestors));
    const overlap = diffNameOnly(mergeBase, head).filter(
      (path) =>
        theirFiles.has(path) ||
        theirDirs.has(path) ||
        ancestors(path).some((dir) => theirFiles.has(dir)),
    );
    if (overlap.length > 0) {
      const restored = new Set(overlap);
      restore = parseRawDiff(
        git("diff", "--no-renames", "--raw", "--no-abbrev", "-z", head, mergeBase),
      ).filter((entry) => restored.has(entry.path));
      mergeParent = localCommit(treeWith(head, restore), head);
    }
  }
  const prep = changesFromRawEntries(restore, (entry) => git("cat-file", "blob", entry.newSha));
  const expectedTree = tryMergeTree(mergeParent, mergeHead);
  if (expectedTree === null) {
    throw new Error(
      "cannot publish this merge with signed commits: GitHub's merge would still conflict after restoring the overlapping paths. Ask a person to push the merge with a signing key. Your staged resolution is preserved.",
    );
  }
  stagedChanges(expectedTree);

  const temp = "gh-signed-commit/" + mergeHead.slice(0, 12) + "-" + Date.now().toString(36);
  let created = false;
  let oid = null;
  try {
    await request("POST", "/repos/" + owner + "/" + repo + "/git/refs", {
      ref: "refs/heads/" + temp,
      sha: head,
    });
    created = true;
    let tip = head;
    if (restore.length > 0) {
      const trailers = (options.body || "")
        .split(/\r?\n/)
        .filter((line) => /^(?:Signed-off-by|Co-authored-by): \S/i.test(line))
        .join("\n");
      tip = await createCommitOnBranch(
        temp,
        head,
        commitMessage("Prepare merge of " + label + " into " + options.branch, trailers),
        prep,
      );
    }
    const mergeOid = await mergeBranchOnGitHub(
      temp,
      mergeHead,
      options.body ? headline + "\n\n" + options.body : headline,
    );
    if (mergeOid === null) throw new Error("GitHub reported " + tip + " already contains " + label);
    expectFetched(temp, mergeOid, tip, expectedTree, mergeHead);
    const resolve = stagedChanges("FETCH_HEAD");
    if (resolve.additions.length > 0 || resolve.deletions.length > 0) {
      const resolution = await createCommitOnBranch(
        temp,
        mergeOid,
        commitMessage(
          restore.length > 0 ? headline + " (resolve conflicts)" : headline,
          options.body,
        ),
        resolve,
      );
      expectFetched(temp, resolution, mergeOid, stagedTree);
      oid = resolution;
    } else oid = mergeOid;
    await request(
      "PATCH",
      "/repos/" + owner + "/" + repo + "/git/refs/" + refPath(options.branch),
      { sha: oid, force: false },
    );
  } catch (error) {
    const now = await branchHead(options.branch).catch(() => null);
    if (oid === null || now !== oid) {
      const state =
        now === head
          ? options.branch + " was not changed"
          : options.branch + " now points at " + (now || "an unknown commit");
      throw new Error(
        (error instanceof Error ? error.message : String(error)) +
          "; " +
          state +
          ", and the staged resolution is preserved",
      );
    }
  } finally {
    if (created || (await branchHead(temp).catch(() => null))) {
      const deleted = await fetch(
        api + "/repos/" + owner + "/" + repo + "/git/refs/" + refPath(temp),
        { method: "DELETE", headers },
      ).catch(() => null);
      if (!deleted || !deleted.ok)
        process.stderr.write(
          "gh-signed-commit: could not delete temporary branch " + temp + "; delete it by hand\n",
        );
    }
  }
  for (const name of ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE"]) {
    fs.rmSync(git("rev-parse", "--git-path", name).toString().trim(), { force: true });
  }
  git("reset", "--soft", oid);
  git("update-ref", "refs/remotes/origin/" + options.branch, oid);
  process.stdout.write(oid + "\n");
}

async function publishLocalPush() {
  const branches = options.branches;
  if (branches.length > MAX_PUSH_BRANCHES) {
    throw new Error("at most " + MAX_PUSH_BRANCHES + " branches can be pushed at once");
  }
  const branchSet = new Set();
  for (const branch of branches) {
    if (branchSet.has(branch)) throw new Error("duplicate --branch: " + branch);
    branchSet.add(branch);
  }
  for (const branch of options.leases.keys()) {
    if (!branchSet.has(branch)) {
      throw new Error("--force-with-lease branch " + branch + " is not in --branch list");
    }
  }
  if (git("ls-files", "-u", "-z").length > 0) {
    throw new Error(
      "unresolved conflicts remain; resolve conflicts before running gh-signed-commit --push",
    );
  }
  const headSymRef = trySymbolicRef("HEAD");
  const checkedOutBranch =
    headSymRef && headSymRef.startsWith("refs/heads/")
      ? headSymRef.slice("refs/heads/".length)
      : null;
  if (checkedOutBranch && branchSet.has(checkedOutBranch)) {
    ensureNoUnstagedTrackedChanges();
    assertGitQuiet(
      ["diff", "--cached", "--quiet"],
      "staged changes would be overwritten; commit or unstage them before running --push",
    );
  }

  const localHeads = new Map();
  const localTrees = new Map();
  for (const branch of branches) {
    const oid = tryRevParse("refs/heads/" + branch + "^{commit}");
    if (!oid) throw new Error("local branch not found: " + branch);
    localHeads.set(branch, oid);
    localTrees.set(
      branch,
      git("rev-parse", oid + "^{tree}")
        .toString()
        .trim(),
    );
  }

  const remoteState = await resolvePushState(branches);
  const targets = [];
  for (const branch of branches) {
    const localOid = localHeads.get(branch);
    const remoteOid = remoteState.branches.get(branch) ?? null;
    const explicitLease = options.leases.has(branch);
    const hasLease = explicitLease || options.leaseAll;

    let expectedRemoteOid = remoteOid;
    if (explicitLease) {
      const expect = options.leases.get(branch);
      if (expect === undefined) {
        expectedRemoteOid = tryRevParse("refs/remotes/origin/" + branch + "^{commit}");
        if (!expectedRemoteOid) {
          throw new Error(
            "no remote-tracking ref origin/" +
              branch +
              " for --force-with-lease; fetch origin or pass --force-with-lease=" +
              branch +
              ":<sha>",
          );
        }
      } else if (expect === "") {
        expectedRemoteOid = null;
      } else {
        expectedRemoteOid = resolveLeaseOid(branch, expect);
      }
    } else if (options.leaseAll) {
      expectedRemoteOid = tryRevParse("refs/remotes/origin/" + branch + "^{commit}");
    }

    if (expectedRemoteOid !== remoteOid) {
      throw new Error(
        "stale remote ref for " +
          branch +
          ": expected " +
          (expectedRemoteOid || "absent") +
          ", remote is at " +
          (remoteOid || "absent") +
          "; fetch and re-check before pushing",
      );
    }

    if (remoteOid !== null && localOid === remoteOid) {
      targets.push({ branch, force: false, localOid, noOp: true, remoteOid });
      continue;
    }

    const isFastForward = remoteOid === null || isAncestor(remoteOid, localOid);
    if (!isFastForward) {
      if (remoteState.defaultBranch && branch === remoteState.defaultBranch) {
        throw new Error("cannot force-push the default branch " + branch);
      }
      if (!hasLease) {
        throw new Error(
          branch +
            " is not a fast-forward of remote " +
            remoteOid.slice(0, 7) +
            "; pass --force-with-lease to publish rewritten commits",
        );
      }
    } else if (hasLease && remoteState.defaultBranch && branch === remoteState.defaultBranch) {
      throw new Error("cannot use --force-with-lease on the default branch " + branch);
    }

    targets.push({
      branch,
      force: !isFastForward,
      localOid,
      noOp: false,
      remoteOid,
    });
  }

  const activeTargets = targets.filter((target) => !target.noOp);
  if (activeTargets.length === 0) {
    writePushOutput(targets, (target) => target.remoteOid);
    return;
  }

  const knownRemoteOids = [];
  if (remoteState.defaultBranchOid && tryRevParse(remoteState.defaultBranchOid + "^{commit}")) {
    knownRemoteOids.push(remoteState.defaultBranchOid);
  }
  for (const oid of remoteState.branches.values()) {
    if (oid && tryRevParse(oid + "^{commit}")) knownRemoteOids.push(oid);
  }

  const revListArgs = [
    "rev-list",
    "--topo-order",
    "--reverse",
    ...activeTargets.map((target) => target.localOid),
    "--not",
    "--remotes=origin",
    ...knownRemoteOids,
  ];
  const replayOids = git(...revListArgs)
    .toString()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  if (replayOids.length > MAX_REPLAY_COMMITS) {
    throw new Error(
      "refusing to replay " +
        replayOids.length +
        " commits (limit " +
        MAX_REPLAY_COMMITS +
        "); rebase onto a pushed base or push in smaller batches",
    );
  }

  const replaySet = new Set(replayOids);
  const boundaryOids = new Set();
  const plan = [];
  for (const oid of replayOids) {
    const parents = git("show", "-s", "--format=%P", oid)
      .toString()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (parents.length === 0) {
      throw new Error("cannot replay root commit " + oid.slice(0, 7) + " with signed commits");
    }
    if (parents.length > 1) {
      throw new Error(
        "cannot replay merge commit " +
          oid.slice(0, 7) +
          " with --push; rebase linearly or use --merge",
      );
    }
    const parentOid = parents[0];
    if (!replaySet.has(parentOid)) boundaryOids.add(parentOid);
    const changes = changesFromRawEntries(
      parseRawDiff(git("diff", "--no-renames", "--raw", "--no-abbrev", "-z", parentOid, oid)),
      (entry) => git("cat-file", "blob", entry.newSha),
    );
    const rawMessage = git("show", "-s", "--format=%B", oid).toString("utf8");
    const message = splitAndAttributeCommitMessage(rawMessage, options.body);
    const expectedTree = git("rev-parse", oid + "^{tree}")
      .toString()
      .trim();
    plan.push({ changes, expectedTree, localOid: oid, message, parentOid });
  }
  for (const target of activeTargets) {
    if (!replaySet.has(target.localOid)) boundaryOids.add(target.localOid);
  }

  const remoteCommitCache = new Map();
  for (const oid of boundaryOids) {
    const onGitHub = await commitExistsOnGitHub(oid, remoteCommitCache);
    if (!onGitHub) {
      throw new Error(
        "base commit " +
          oid.slice(0, 7) +
          " is not on GitHub; push the base branch first or include it in --push",
      );
    }
  }

  const signedByLocal = new Map();
  for (const oid of boundaryOids) signedByLocal.set(oid, oid);

  const shallow = isShallowRepository();
  const temp =
    "gh-signed-commit/push-" +
    Date.now().toString(36) +
    "-" +
    crypto.randomBytes(4).toString("hex");
  let tempCreated = false;
  let tempHead = null;
  let chainLength = 0;

  try {
    if (plan.length > 0) {
      const initialBase = signedByLocal.get(plan[0].parentOid);
      await request("POST", "/repos/" + owner + "/" + repo + "/git/refs", {
        ref: "refs/heads/" + temp,
        sha: initialBase,
      });
      tempCreated = true;
      tempHead = initialBase;

      for (const step of plan) {
        const signedParent = signedByLocal.get(step.parentOid);
        if (!signedParent) {
          throw new Error("missing signed parent for commit " + step.localOid.slice(0, 7));
        }
        if (tempHead !== signedParent) {
          fetchTempBranch(temp, shallow, chainLength);
          await request("PATCH", "/repos/" + owner + "/" + repo + "/git/refs/" + refPath(temp), {
            sha: signedParent,
            force: true,
          });
          tempHead = signedParent;
          chainLength = 0;
        }
        const signedOid = await createCommitOnBranch(
          temp,
          signedParent,
          step.message,
          step.changes,
        );
        signedByLocal.set(step.localOid, signedOid);
        tempHead = signedOid;
        chainLength += 1;
      }
      fetchTempBranch(temp, shallow, chainLength);
    }

    const refUpdates = [];
    for (const target of activeTargets) {
      const signedTip = signedByLocal.get(target.localOid);
      if (!signedTip) {
        throw new Error("missing signed commit for branch " + target.branch);
      }
      const fetchedTree = tryRevParse(signedTip + "^{tree}");
      const expectedTree = localTrees.get(target.branch);
      if (fetchedTree !== expectedTree) {
        throw new Error(
          "GitHub commit " +
            signedTip +
            " for " +
            target.branch +
            " has tree " +
            (fetchedTree || "missing") +
            ", expected " +
            expectedTree +
            "; target branches were not changed",
        );
      }
      refUpdates.push({
        afterOid: signedTip,
        beforeOid: target.remoteOid ?? ZERO_OID,
        force: target.force,
        name: "refs/heads/" + target.branch,
      });
    }

    await updateRefsOnGitHub(remoteState.repositoryId, refUpdates);
  } finally {
    if (tempCreated || (plan.length > 0 && (await branchHead(temp).catch(() => null)))) {
      const deleted = await fetch(
        api + "/repos/" + owner + "/" + repo + "/git/refs/" + refPath(temp),
        { method: "DELETE", headers },
      ).catch(() => null);
      if (!deleted || !deleted.ok) {
        process.stderr.write(
          "gh-signed-commit: could not delete temporary branch " + temp + "; delete it by hand\n",
        );
      }
    }
  }

  for (const target of activeTargets) {
    const signedTip = signedByLocal.get(target.localOid);
    git("update-ref", "refs/remotes/origin/" + target.branch, signedTip);
    try {
      git("update-ref", "refs/heads/" + target.branch, signedTip, target.localOid);
    } catch {
      process.stderr.write(
        "gh-signed-commit: published " +
          target.branch +
          " (" +
          signedTip +
          "), but local refs/heads/" +
          target.branch +
          " moved concurrently and was left unchanged\n",
      );
    }
  }

  writePushOutput(targets, (target) =>
    target.noOp ? target.remoteOid : signedByLocal.get(target.localOid),
  );
}

function writePushOutput(targets, resolveOid) {
  if (targets.length === 1) {
    process.stdout.write(resolveOid(targets[0]) + "\n");
    return;
  }
  for (const target of targets) {
    process.stdout.write(target.branch + " " + resolveOid(target) + "\n");
  }
}

function fetchTempBranch(branch, shallow, chainLength) {
  if (chainLength <= 0) return;
  const depthArgs = shallow ? ["--depth", String(chainLength + 1)] : [];
  git("fetch", "--no-tags", "--refmap=", ...depthArgs, "origin", branch);
}

function resolveLeaseOid(branch, expect) {
  if (/^[0-9a-f]{40}$/i.test(expect)) return expect.toLowerCase();
  const resolved = tryRevParse(expect + "^{commit}");
  if (!resolved) {
    throw new Error("invalid --force-with-lease expectation for " + branch + ": " + expect);
  }
  return resolved;
}

function isAncestor(ancestorOid, descendantOid) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestorOid, descendantOid], {
      stdio: "ignore",
    });
    return true;
  } catch (error) {
    if (error && (error.status === 1 || error.status === 128)) return false;
    throw error;
  }
}

function trySymbolicRef(ref) {
  try {
    return (
      execFileSync("git", ["symbolic-ref", "-q", ref], {
        stdio: ["ignore", "pipe", "ignore"],
      })
        .toString()
        .trim() || null
    );
  } catch {
    return null;
  }
}

function splitAndAttributeCommitMessage(rawMessage, extraBody) {
  const normalized = rawMessage.replace(/\r\n/g, "\n").trimEnd();
  const newline = normalized.indexOf("\n");
  const headline = newline === -1 ? normalized : normalized.slice(0, newline);
  let body = newline === -1 ? "" : normalized.slice(newline + 1).replace(/^\n/, "");
  if (extraBody && extraBody.trim()) {
    const lines = extraBody
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    for (const line of lines) {
      body = appendTrailerLine(body, line);
    }
  }
  return commitMessage(headline || "Update", body || undefined);
}

function appendTrailerLine(body, trailer) {
  const existing = body.split("\n").map((line) => line.trim().toLowerCase());
  if (existing.includes(trailer.toLowerCase())) return body;
  const trimmed = body.trimEnd();
  if (!trimmed) return trailer;
  const paragraphs = trimmed.split(/\n[ \t]*\n/);
  const last = paragraphs[paragraphs.length - 1].split("\n");
  const extendsTrailers = last.every((line) => TRAILER_LINE.test(line));
  return trimmed + (extendsTrailers ? "\n" : "\n\n") + trailer;
}

async function resolvePushState(branches) {
  const varDecls = ["$owner: String!", "$repo: String!"];
  const refFields = [];
  const variables = { owner, repo };
  for (let i = 0; i < branches.length; i += 1) {
    varDecls.push("$ref" + i + ": String!");
    refFields.push("b" + i + ": ref(qualifiedName: $ref" + i + ") { target { oid } }");
    variables["ref" + i] = "refs/heads/" + branches[i];
  }
  const query =
    "query ResolvePush(" +
    varDecls.join(", ") +
    ") { repository(owner: $owner, name: $repo) { id defaultBranchRef { name target { oid } } " +
    refFields.join(" ") +
    " } }";
  const response = await fetch(api + "/graphql", {
    method: "POST",
    headers,
    body: JSON.stringify({ query, variables }),
  });
  const payload = await response.json();
  if (!response.ok || payload.errors?.length) {
    throw new Error(
      "GitHub ref lookup failed: " +
        (payload.errors?.map((item) => item.message).join("; ") || response.status),
    );
  }
  const repository = payload.data?.repository;
  if (!repository) throw new Error("GitHub repository not found: " + options.repo);
  const branchMap = new Map();
  for (let i = 0; i < branches.length; i += 1) {
    branchMap.set(branches[i], repository["b" + i]?.target?.oid ?? null);
  }
  return {
    branches: branchMap,
    defaultBranch: repository.defaultBranchRef?.name ?? null,
    defaultBranchOid: repository.defaultBranchRef?.target?.oid ?? null,
    repositoryId: repository.id,
  };
}

async function commitExistsOnGitHub(oid, cache) {
  if (cache.has(oid)) return cache.get(oid);
  const response = await fetch(api + "/repos/" + owner + "/" + repo + "/commits/" + oid, {
    headers,
  });
  const exists = response.ok;
  cache.set(oid, exists);
  return exists;
}

async function updateRefsOnGitHub(repositoryId, refUpdates) {
  const query =
    "mutation UpdateRefs($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }";
  const response = await fetch(api + "/graphql", {
    method: "POST",
    headers,
    body: JSON.stringify({
      query,
      variables: {
        input: {
          refUpdates,
          repositoryId,
        },
      },
    }),
  });
  const payload = await response.json();
  if (!response.ok || payload.errors?.length) {
    throw new Error(
      "GitHub ref update failed: " +
        (payload.errors?.map((item) => item.message).join("; ") || response.status),
    );
  }
}

function expectFetched(branch, oid, parent, tree, second) {
  git("fetch", "--no-tags", "--refmap=", "origin", branch);
  const [tip, first, fetchedTree] = git(
    "rev-parse",
    "FETCH_HEAD",
    "FETCH_HEAD^1",
    "FETCH_HEAD^{tree}",
  )
    .toString()
    .trim()
    .split("\n");
  if (
    tip !== oid ||
    first !== parent ||
    fetchedTree !== tree ||
    (second && tryRevParse("FETCH_HEAD^2") !== second)
  ) {
    throw new Error("GitHub commit " + oid + " does not have the expected parent and tree");
  }
}

function ancestors(path) {
  const parts = path.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

function refPath(branch) {
  return ["heads", ...branch.split("/")].map(encodeURIComponent).join("/");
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
  if (base !== options.branch && !response.ok) {
    throw new Error(
      "GitHub could not merge " +
        head +
        " the way the local merge did (" +
        (payload.message || response.status) +
        "); ask a person to push this merge with a signing key",
    );
  }
  if (response.status === 409) {
    throw new Error(
      "merge conflict merging " +
        head +
        " into " +
        options.branch +
        "; resolve locally with git merge " +
        head +
        ", stage resolved files with git add, and run gh-signed-commit --repo " +
        options.repo +
        " --branch " +
        options.branch,
    );
  }
  if (!response.ok)
    throw new Error(
      "GitHub merge failed: " +
        (payload.message || response.status) +
        "; --merge takes a branch name or commit SHA that exists on GitHub, such as main rather than origin/main",
    );
  if (!payload.sha) throw new Error("GitHub merge returned no sha");
  if (payload.commit?.verification && payload.commit.verification.verified !== true) {
    throw new Error(
      "GitHub did not verify merge commit " +
        payload.sha +
        " (" +
        (payload.commit.verification.reason || "unverified") +
        ")",
    );
  }
  return payload.sha;
}

function commitMessage(headline, body) {
  return body ? { headline, body } : { headline };
}

function syncStagedCheckout(oid, expectedTree) {
  git("fetch", "--no-tags", "origin", options.branch);
  if (git("rev-parse", "FETCH_HEAD^{tree}").toString().trim() !== expectedTree) {
    throw new Error(
      "GitHub created commit " +
        oid +
        " on " +
        options.branch +
        ", but its tree differs from the staged tree, so the checkout was left unchanged. The local HEAD may not match the remote branch, or GitHub did not keep a file mode. Inspect git diff --cached FETCH_HEAD before you continue.",
    );
  }
  git("reset", "--soft", "FETCH_HEAD");
}

function isShallowRepository() {
  return git("rev-parse", "--is-shallow-repository").toString().trim() === "true";
}

function ensureNoUnstagedTrackedChanges() {
  if (git("ls-files", "-u", "-z").length > 0) {
    throw new Error(
      "unresolved merge conflicts remain; resolve conflicts and stage them with git add before running gh-signed-commit",
    );
  }
  assertGitQuiet(
    ["diff", "--quiet"],
    "unstaged tracked changes would be unsafe; preserve them and use a clean worktree, or stage only changes authorized for this commit. Do not stash, revert, or overwrite unrelated user changes without explicit authorization.",
  );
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
  return changesFromRawEntries(
    parseRawDiff(git("diff", "--cached", "--no-renames", "--raw", "--no-abbrev", "-z", baseRef)),
    (entry) => git("show", ":0:" + entry.path),
  );
}

function changesFromRawEntries(entries, readContents) {
  const additions = [];
  const deletions = [];
  for (const entry of entries) {
    if (entry.status === "A" || entry.status === "M" || entry.status === "T") {
      const addsRegularFile = entry.oldMode === "000000" && entry.newMode === "100644";
      const keepsRegularMode =
        entry.oldMode === entry.newMode &&
        (entry.newMode === "100644" || entry.newMode === "100755");
      if (!addsRegularFile && !keepsRegularMode) {
        throw new Error(
          "cannot safely publish " +
            JSON.stringify(entry.path) +
            " (mode " +
            entry.oldMode +
            " -> " +
            entry.newMode +
            "); gh-signed-commit adds non-executable regular files and edits regular files without changing their mode. Use native git commit -S with a configured signing key and git push for new executable files, symlinks, submodules, or mode changes. Without a signing key, ask a person to make this change instead of publishing it another way. Your staged changes are preserved.",
        );
      }
      additions.push({ path: entry.path, contents: readContents(entry).toString("base64") });
    } else if (entry.status === "D") deletions.push({ path: entry.path });
    else if (entry.status === "U") throw new Error("unmerged path: " + entry.path);
    else throw new Error("unsupported staged status " + entry.status + " for " + entry.path);
  }
  return { additions, deletions };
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
  const env = {
    ...process.env,
    GIT_INDEX_FILE: git("rev-parse", "--git-path", "gh-signed-commit-index").toString().trim(),
  };
  const input = entries
    .map(
      (entry) =>
        (entry.status === "D" ? "0 " + "0".repeat(40) : entry.newMode + " " + entry.newSha) +
        "\t" +
        entry.path +
        "\0",
    )
    .join("");
  try {
    execFileSync("git", ["read-tree", base], { env, stdio: ["ignore", "ignore", "inherit"] });
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      env,
      input,
      stdio: ["pipe", "ignore", "inherit"],
    });
    return execFileSync("git", ["write-tree"], { env, stdio: ["ignore", "pipe", "inherit"] })
      .toString()
      .trim();
  } finally {
    fs.rmSync(env.GIT_INDEX_FILE, { force: true });
  }
}

function localCommit(tree, parent) {
  const identity = {
    GIT_AUTHOR_NAME: "gh-signed-commit",
    GIT_AUTHOR_EMAIL: "gh-signed-commit@localhost",
    GIT_COMMITTER_NAME: "gh-signed-commit",
    GIT_COMMITTER_EMAIL: "gh-signed-commit@localhost",
  };
  return execFileSync(
    "git",
    ["commit-tree", "--no-gpg-sign", tree, "-p", parent, "-m", "prepare merge"],
    { env: { ...process.env, ...identity }, stdio: ["ignore", "pipe", "inherit"] },
  )
    .toString()
    .trim();
}

function diffNameOnly(fromRef, toRef) {
  return git("diff", "--no-renames", "--name-only", "-z", fromRef, toRef)
    .toString()
    .split("\0")
    .filter(Boolean);
}

function findMergeBase(left, right) {
  try {
    return git("merge-base", left, right).toString().trim();
  } catch {
    throw new Error(
      "could not find merge-base between " +
        left +
        " and " +
        right +
        "; fetch shared history before publishing a merge",
    );
  }
}

function tryMergeTree(left, right) {
  try {
    return execFileSync("git", ["merge-tree", "--write-tree", left, right], {
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: Infinity,
    })
      .toString()
      .split("\n")[0]
      .trim();
  } catch (error) {
    if (error && error.status === 1) return null;
    throw error;
  }
}

function isGitRepository() {
  try {
    return (
      execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
        stdio: ["ignore", "pipe", "ignore"],
      })
        .toString()
        .trim() === "true"
    );
  } catch {
    return false;
  }
}

function tryRevParse(ref) {
  try {
    return (
      execFileSync("git", ["rev-parse", "--verify", "-q", ref], {
        stdio: ["ignore", "pipe", "ignore"],
      })
        .toString()
        .trim() || null
    );
  } catch {
    return null;
  }
}

function readMergeHead() {
  const file = git("rev-parse", "--git-path", "MERGE_HEAD").toString().trim();
  if (!fs.existsSync(file)) return null;
  const lines = fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 1)
    throw new Error("octopus merges with multiple MERGE_HEAD entries are not supported");
  return lines[0] || null;
}

function readMergeHeadline() {
  const file = git("rev-parse", "--git-path", "MERGE_MSG").toString().trim();
  if (!fs.existsSync(file)) return "";
  return (
    fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .find((line) => line.trim() && !line.startsWith("#"))
      ?.trim() || ""
  );
}

async function resolveBranchAndBase(branchName, baseName) {
  const query = baseName
    ? "query ResolveBranch($owner: String!, $repo: String!, $branch: String!, $base: String!) { repository(owner: $owner, name: $repo) { branch: ref(qualifiedName: $branch) { target { oid } } base: ref(qualifiedName: $base) { target { oid } } } }"
    : "query ResolveBranch($owner: String!, $repo: String!, $branch: String!) { repository(owner: $owner, name: $repo) { branch: ref(qualifiedName: $branch) { target { oid } } defaultBranchRef { name target { oid } } } }";
  const variables = baseName
    ? { owner, repo, branch: "refs/heads/" + branchName, base: "refs/heads/" + baseName }
    : { owner, repo, branch: "refs/heads/" + branchName };
  const response = await fetch(api + "/graphql", {
    method: "POST",
    headers,
    body: JSON.stringify({ query, variables }),
  });
  const payload = await response.json();
  if (!response.ok || payload.errors?.length) {
    throw new Error(
      "GitHub ref lookup failed: " +
        (payload.errors?.map((item) => item.message).join("; ") || response.status),
    );
  }
  const repository = payload.data?.repository;
  if (!repository) throw new Error("GitHub repository not found: " + options.repo);
  const branchOid = repository.branch?.target?.oid ?? null;
  if (branchOid !== null) return { baseHead: null, baseName: null, branchHead: branchOid };
  const resolvedBaseName = baseName || repository.defaultBranchRef?.name || null;
  const resolvedBaseHead = baseName
    ? (repository.base?.target?.oid ?? null)
    : (repository.defaultBranchRef?.target?.oid ?? null);
  return { baseHead: resolvedBaseHead, baseName: resolvedBaseName, branchHead: null };
}

async function branchHead(branch) {
  const response = await fetch(
    api + "/repos/" + owner + "/" + repo + "/git/ref/" + encodeURIComponent("heads/" + branch),
    { headers },
  );
  if (response.status === 404) return null;
  const payload = await response.json();
  if (!response.ok) throw new Error("GitHub ref lookup failed: " + response.status);
  return payload.object.sha;
}

async function request(method, path, body) {
  const response = await fetch(api + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json();
  if (!response.ok)
    throw new Error("GitHub " + method + " " + path + " failed: " + response.status);
  return payload;
}

function git(...values) {
  return execFileSync("git", values, { stdio: ["ignore", "pipe", "inherit"], maxBuffer: Infinity });
}

function fail(message) {
  process.stderr.write("gh-signed-commit: " + message + "\n");
  process.exit(1);
}
