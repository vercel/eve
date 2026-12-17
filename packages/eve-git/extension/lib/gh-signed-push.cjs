#!/usr/bin/env node
const crypto = require("node:crypto");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ZERO_OID = "0".repeat(40);
const MAX_BRANCHES = 20;
const MAX_COMMITS = 100;
const TRAILER_LINE = /^[A-Za-z0-9][A-Za-z0-9-]*: \S/;
const SIGN_OFF_LINE = /^signed-off-by:[ \t]*(.*?)[ \t]*<([^<>\s]+)>[ \t]*$/gim;
const REAL_GIT = resolveRealGit();
const API = "https://api.github.com";
const GH_TOKEN = process.env.GH_TOKEN || "";
delete process.env.GH_TOKEN;

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));

async function main() {
  const rawArgs = process.argv.slice(2);
  const parsedCommand = parseGitCommand(rawArgs);
  if (!parsedCommand.isPush) {
    passthroughRealGit(rawArgs);
    return;
  }
  if (parsedCommand.hasPushOption) {
    fail("signed push does not support push options");
  }
  const parsed = parsePushArgs(parsedCommand.pushArgs);
  if (parsed.hasPushOption) {
    fail("signed push does not support push options");
  }
  if (parsed.all || parsed.mirror) {
    fail("--all and --mirror are not supported with signed push; name branches explicitly");
  }
  if (parsed.followTags) {
    fail("--follow-tags is not supported with signed push; push branches and tags separately");
  }
  if (parsed.prune) {
    fail("--prune is not supported with signed push; delete remote branches separately");
  }

  const gitBaseArgs = parsedCommand.gitBaseArgs;
  const runGit = (...values) =>
    execFileSync(REAL_GIT, [...gitBaseArgs, ...values], {
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: Infinity,
    });
  const tryGit = (...values) => {
    try {
      return (
        execFileSync(REAL_GIT, [...gitBaseArgs, ...values], {
          stdio: ["ignore", "pipe", "ignore"],
          maxBuffer: Infinity,
        })
          .toString()
          .trim() || null
      );
    } catch {
      return null;
    }
  };

  if (parsed.deleteFlag || parsed.tagsFlag) {
    passthroughRealGit(rawArgs);
    return;
  }

  const remoteName = resolveRemoteName(parsed.remote, tryGit);
  const pushRemote = resolvePushRemote(remoteName, tryGit);
  if (!pushRemote.githubRepo) {
    passthroughRealGit(rawArgs);
    return;
  }
  const { isNamedRemote, githubRepo, remoteUrl, fetchTarget } = pushRemote;

  const expectedRepo = process.env.EVE_GIT_EXPECTED_REPOSITORY?.trim();
  if (expectedRepo && expectedRepo.toLowerCase() !== githubRepo.full.toLowerCase()) {
    fail(
      "remote " +
        remoteName +
        " points to " +
        githubRepo.full +
        ", but this command declared repository " +
        expectedRepo +
        "; set repository to " +
        githubRepo.full,
    );
  }

  if (!GH_TOKEN) {
    fail("GH_TOKEN is not set; invoke git push through the configured authenticated gh tool");
  }

  const refspecs = resolveRefspecs(parsed.refspecs, remoteName, isNamedRemote, tryGit);
  if (refspecs.every((spec) => spec.kind === "delete" || spec.kind === "tag")) {
    passthroughRealGit(rawArgs);
    return;
  }
  if (refspecs.some((spec) => spec.kind !== "branch")) {
    fail(
      "cannot mix signed branch pushes with branch deletions or tag pushes in one command; run them separately",
    );
  }

  const seenDestinations = new Set();
  for (const spec of refspecs) {
    if (seenDestinations.has(spec.dstBranch)) {
      fail("duplicate destination branch in push: " + spec.dstBranch);
    }
    seenDestinations.add(spec.dstBranch);
  }
  if (refspecs.length > MAX_BRANCHES) {
    fail("signed push supports at most " + MAX_BRANCHES + " branches per push");
  }

  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: "Bearer " + GH_TOKEN,
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  const remoteState = await resolveRepoAndRefs(
    githubRepo.owner,
    githubRepo.name,
    refspecs,
    headers,
  );
  const plans = [];
  for (let i = 0; i < refspecs.length; i += 1) {
    const spec = refspecs[i];
    const localOid = tryGit("rev-parse", "--verify", spec.src + "^{commit}");
    if (!localOid) {
      fail("src refspec " + spec.src + " does not match any commit");
    }
    const remoteOid = remoteState.remoteOids[i];
    const lease = matchLease(spec.dstBranch, parsed);
    const isAncestorLocal = (ancestor, descendant) => {
      if (!ancestor || !descendant) return false;
      if (ancestor === descendant) return true;
      const result = spawnSync(
        REAL_GIT,
        [...gitBaseArgs, "merge-base", "--is-ancestor", ancestor, descendant],
        { stdio: "ignore" },
      );
      return result.status === 0;
    };

    let useCompareAndSwap = true;
    let expectedRemoteOid = remoteOid ?? ZERO_OID;
    let forced = Boolean(parsed.force || spec.force);

    if (lease) {
      forced = true;
      useCompareAndSwap = true;
      if (lease.expect === "") {
        if (remoteOid !== null) {
          fail("! [rejected] " + spec.dstBranch + " -> " + spec.dstBranch + " (stale info)");
        }
        expectedRemoteOid = ZERO_OID;
      } else {
        const expectOid = lease.expect
          ? tryGit("rev-parse", "--verify", lease.expect + "^{commit}") || lease.expect
          : tryGit("rev-parse", "--verify", "refs/remotes/" + remoteName + "/" + spec.dstBranch);
        if (!expectOid) {
          if (remoteOid !== null) {
            fail("! [rejected] " + spec.dstBranch + " -> " + spec.dstBranch + " (stale info)");
          }
          expectedRemoteOid = ZERO_OID;
        } else {
          if (remoteOid !== expectOid) {
            fail("! [rejected] " + spec.dstBranch + " -> " + spec.dstBranch + " (stale info)");
          }
          expectedRemoteOid = expectOid;
        }
      }
      if (parsed.forceIfIncludes && remoteOid !== null) {
        const reflogTarget = spec.localBranch ? "refs/heads/" + spec.localBranch : "HEAD";
        const reflog = tryGit("reflog", "-n", "50", "--format=%H", reflogTarget) || "";
        const reflogTips = [...new Set(reflog.split(/\r?\n/).filter(Boolean))];
        const included =
          isAncestorLocal(remoteOid, localOid) ||
          reflogTips.some((tip) => isAncestorLocal(remoteOid, tip));
        if (!included) {
          fail(
            "! [rejected] " +
              spec.dstBranch +
              " -> " +
              spec.dstBranch +
              " (remote ref updated since checkout)",
          );
        }
      }
    } else if (forced) {
      useCompareAndSwap = false;
      expectedRemoteOid = remoteOid ?? ZERO_OID;
    } else if (remoteOid !== null && !isAncestorLocal(remoteOid, localOid)) {
      fail("! [rejected] " + spec.src + " -> " + spec.dstBranch + " (non-fast-forward)");
    }

    plans.push({
      ...spec,
      localOid,
      remoteOid,
      forced,
      useCompareAndSwap,
      expectedRemoteOid,
      alreadyUpToDate: remoteOid === localOid,
      fastForward: remoteOid !== null && isAncestorLocal(remoteOid, localOid),
    });
  }

  const published = new Map();
  const knownRemoteOids = new Set();
  for (const plan of plans) {
    if (plan.remoteOid !== null) {
      knownRemoteOids.add(plan.remoteOid);
    }
    if (plan.alreadyUpToDate) {
      published.set(plan.localOid, plan.localOid);
    }
  }

  const activePlans = plans.filter((plan) => !plan.alreadyUpToDate);
  if (activePlans.length === 0) {
    if (!parsed.dryRun) {
      applyUpstreamConfig(plans, remoteName, isNamedRemote, parsed.setUpstream, runGit);
    }
    if (!parsed.quiet) {
      process.stderr.write("Everything up-to-date\n");
    }
    return;
  }

  const knownLocalExcludes = [...knownRemoteOids].filter(
    (oid) => tryGit("rev-parse", "--verify", oid + "^{commit}") !== null,
  );
  const remoteRefExcludes =
    isNamedRemote && tryGit("for-each-ref", "--count=1", "refs/remotes/" + remoteName) !== null
      ? ["--remotes=" + remoteName]
      : tryGit("for-each-ref", "--count=1", "refs/remotes") !== null
        ? ["--remotes"]
        : [];
  const nonFfExcludes = [...remoteRefExcludes, ...knownLocalExcludes];

  const commitParents = new Map();
  const candidateOrder = [];
  const candidateSet = new Set();
  const externalCheckOids = new Set();

  for (const plan of activePlans) {
    const revArgs = plan.fastForward
      ? [
          "rev-list",
          "--reverse",
          "--topo-order",
          "--parents",
          plan.remoteOid + ".." + plan.localOid,
        ]
      : [
          "rev-list",
          "--reverse",
          "--topo-order",
          "--parents",
          plan.localOid,
          ...(nonFfExcludes.length > 0 ? ["--not", ...nonFfExcludes] : []),
        ];
    const lines = runGit(...revArgs)
      .toString()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (lines.length === 0) {
      externalCheckOids.add(plan.localOid);
      continue;
    }

    for (const line of lines) {
      const [oid, ...parents] = line.split(" ");
      if (!oid) continue;
      if (!commitParents.has(oid)) {
        commitParents.set(oid, parents);
      }
      if (!candidateSet.has(oid)) {
        candidateSet.add(oid);
        candidateOrder.push(oid);
      }
    }
  }

  if (candidateOrder.length > MAX_COMMITS) {
    fail(
      "signed push supports at most " +
        MAX_COMMITS +
        " commits per push (found " +
        candidateOrder.length +
        "); fetch from " +
        remoteName +
        " first or push fewer commits",
    );
  }

  for (const oid of candidateOrder) {
    const parents = commitParents.get(oid) || [];
    if (parents.length === 0) {
      fail("cannot sign root commit " + oid.slice(0, 7) + " without a parent commit on GitHub");
    }
    if (parents.length > 2) {
      fail("octopus merge commit " + oid.slice(0, 7) + " is not supported by signed push");
    }
    for (const parent of parents) {
      if (!candidateSet.has(parent) && !published.has(parent)) {
        externalCheckOids.add(parent);
      }
    }
  }

  const signedCandidateOids = findSignedCommitOids(candidateOrder, gitBaseArgs);
  const externalToCheck = [...externalCheckOids].filter((oid) => !knownRemoteOids.has(oid));
  for (const oid of externalCheckOids) {
    if (knownRemoteOids.has(oid) && !published.has(oid)) {
      published.set(oid, oid);
    }
  }
  const checkOids = [...new Set([...externalToCheck, ...signedCandidateOids])];
  const remoteObjects =
    checkOids.length > 0
      ? await inspectRemoteCommits(githubRepo.owner, githubRepo.name, checkOids, headers)
      : new Map();

  for (const oid of externalToCheck) {
    const info = remoteObjects.get(oid);
    if (!info || !info.exists) {
      fail(
        "base commit " +
          oid.slice(0, 7) +
          " is not on GitHub (" +
          githubRepo.full +
          "); fetch from " +
          remoteName +
          " and rebase or push the base branch first",
      );
    }
    if (!published.has(oid)) {
      published.set(oid, oid);
    }
  }

  const orderedCandidates = topoSortCommits(candidateOrder, commitParents);
  const commitsToReplay = [];
  for (const oid of orderedCandidates) {
    const parents = commitParents.get(oid) || [];
    const info = remoteObjects.get(oid);
    const allParentsPublished = parents.every((parent) => published.has(parent));
    if (allParentsPublished && info && info.exists && info.verified) {
      published.set(oid, oid);
      continue;
    }
    commitsToReplay.push(oid);
  }

  const coAuthorTrailer = process.env.EVE_GIT_CO_AUTHOR_TRAILER?.trim() || "";
  const preparedCommits = new Map();

  for (const oid of commitsToReplay) {
    const parents = commitParents.get(oid) || [];
    const rawMessage = runGit("show", "-s", "--format=%B", oid).toString();
    const message = formatCommitMessage(rawMessage, coAuthorTrailer);
    const treeOid = runGit("rev-parse", oid + "^{tree}")
      .toString()
      .trim();

    if (parents.length === 1) {
      const parent = parents[0];
      const changes = diffTreeChanges(parent, oid, runGit);
      preparedCommits.set(oid, {
        kind: "single",
        oid,
        parent,
        treeOid,
        message,
        changes,
      });
    } else {
      const [parent1, parent2] = parents;
      const mergePrep = prepareMergeReplay(
        parent1,
        parent2,
        oid,
        treeOid,
        runGit,
        tryGit,
        gitBaseArgs,
      );
      preparedCommits.set(oid, {
        kind: "merge",
        oid,
        parent1,
        parent2,
        treeOid,
        message,
        mergePrep,
      });
    }
  }

  if (parsed.dryRun) {
    if (!parsed.quiet) {
      printDryRunSummary(remoteUrl, activePlans, commitsToReplay.length);
    }
    return;
  }

  const singleStep = commitsToReplay.length === 1 ? preparedCommits.get(commitsToReplay[0]) : null;
  const singleDirectFastPath =
    activePlans.length === 1 &&
    activePlans[0].remoteOid !== null &&
    !activePlans[0].forced &&
    singleStep !== null &&
    singleStep.kind === "single" &&
    singleStep.parent === activePlans[0].remoteOid &&
    singleStep.oid === activePlans[0].localOid;

  if (singleDirectFastPath) {
    const plan = activePlans[0];
    const created = await createCommitOnBranch(
      githubRepo.full,
      plan.dstBranch,
      plan.remoteOid,
      singleStep.message,
      singleStep.changes,
      headers,
    );
    warnSignOffIfMismatched(created.oid, created.author, singleStep.message);
    published.set(singleStep.oid, created.oid);
    fetchAndVerifySingleDirect(
      fetchTarget,
      plan.dstBranch,
      created.oid,
      singleStep.treeOid,
      runGit,
    );
    reconcileLocalRefs([plan], published, remoteName, isNamedRemote, runGit, tryGit);
    applyUpstreamConfig(plans, remoteName, isNamedRemote, parsed.setUpstream, runGit);
    if (!parsed.quiet) {
      printPushSummary(remoteUrl, [plan], published, gitBaseArgs);
    }
    return;
  }

  if (commitsToReplay.length === 0) {
    const refUpdates = buildRefUpdates(activePlans, published, gitBaseArgs);
    await updateRefsAtomically(remoteState.repositoryId, refUpdates, headers);
    reconcileLocalRefs(activePlans, published, remoteName, isNamedRemote, runGit, tryGit);
    applyUpstreamConfig(plans, remoteName, isNamedRemote, parsed.setUpstream, runGit);
    if (!parsed.quiet) {
      printPushSummary(remoteUrl, activePlans, published, gitBaseArgs);
    }
    return;
  }

  const tempBranch = "gh-signed-commit/push-" + crypto.randomBytes(8).toString("hex");
  const firstStep = preparedCommits.get(commitsToReplay[0]);
  const initialParentLocal = firstStep.kind === "single" ? firstStep.parent : firstStep.parent1;
  const initialParentSigned = published.get(initialParentLocal) || initialParentLocal;

  let tempCreated = false;
  let tempDeletePromise = null;
  let tempHead = initialParentSigned;
  const fetchedOids = new Set();

  const startTempDelete = () => {
    if (!tempCreated || tempDeletePromise) return tempDeletePromise;
    tempDeletePromise = fetch(
      API +
        "/repos/" +
        githubRepo.owner +
        "/" +
        githubRepo.name +
        "/git/refs/" +
        refPath(tempBranch),
      { method: "DELETE", headers },
    )
      .then((response) => {
        if (!response.ok) {
          process.stderr.write(
            "gh-signed-push: could not delete temporary branch " +
              tempBranch +
              "; delete it by hand\n",
          );
        }
      })
      .catch(() => {
        process.stderr.write(
          "gh-signed-push: could not delete temporary branch " +
            tempBranch +
            "; delete it by hand\n",
        );
      });
    return tempDeletePromise;
  };

  const fetchTempBranch = () => {
    runGit("fetch", "--no-tags", "--refmap=", fetchTarget, "refs/heads/" + tempBranch);
    fetchedOids.add(tempHead);
  };

  try {
    await requestJson(
      "POST",
      "/repos/" + githubRepo.owner + "/" + githubRepo.name + "/git/refs",
      { ref: "refs/heads/" + tempBranch, sha: initialParentSigned },
      headers,
    );
    tempCreated = true;

    for (const oid of commitsToReplay) {
      const step = preparedCommits.get(oid);
      const localParent = step.kind === "single" ? step.parent : step.parent1;
      const signedParent = published.get(localParent) || localParent;

      if (tempHead !== signedParent) {
        if (!fetchedOids.has(tempHead)) {
          fetchTempBranch();
        }
        await requestJson(
          "PATCH",
          "/repos/" + githubRepo.owner + "/" + githubRepo.name + "/git/refs/" + refPath(tempBranch),
          { sha: signedParent, force: true },
          headers,
        );
        tempHead = signedParent;
      }

      if (step.kind === "single") {
        const created = await createCommitOnBranch(
          githubRepo.full,
          tempBranch,
          signedParent,
          step.message,
          step.changes,
          headers,
        );
        warnSignOffIfMismatched(created.oid, created.author, step.message);
        published.set(oid, created.oid);
        tempHead = created.oid;
      } else {
        const signedParent2 = published.get(step.parent2) || step.parent2;
        const mergedOid = await replayMergeOnTemp({
          githubRepo,
          tempBranch,
          signedParent1: signedParent,
          signedParent2,
          step,
          headers,
          fetchTarget,
          runGit,
          tryGit,
        });
        published.set(oid, mergedOid);
        tempHead = mergedOid;
        fetchedOids.add(mergedOid);
      }
    }

    if (!fetchedOids.has(tempHead)) {
      fetchTempBranch();
    }

    for (const plan of activePlans) {
      const signedOid = published.get(plan.localOid);
      if (!signedOid) {
        throw new Error("internal error: missing signed commit for " + plan.dstBranch);
      }
      const fetchedTree = tryGit("rev-parse", signedOid + "^{tree}");
      const localTree = runGit("rev-parse", plan.localOid + "^{tree}")
        .toString()
        .trim();
      if (fetchedTree !== localTree) {
        throw new Error(
          "GitHub created commit " +
            signedOid +
            " for " +
            plan.dstBranch +
            ", but its tree differs from the local commit tree; remote branches were left unchanged",
        );
      }
    }

    const refUpdates = buildRefUpdates(activePlans, published, gitBaseArgs);
    await updateRefsAtomically(remoteState.repositoryId, refUpdates, headers);
    startTempDelete();
    reconcileLocalRefs(activePlans, published, remoteName, isNamedRemote, runGit, tryGit);
    applyUpstreamConfig(plans, remoteName, isNamedRemote, parsed.setUpstream, runGit);
    if (!parsed.quiet) {
      printPushSummary(remoteUrl, activePlans, published, gitBaseArgs);
    }
  } finally {
    await startTempDelete();
  }
}

async function replayMergeOnTemp({
  githubRepo,
  tempBranch,
  signedParent1,
  signedParent2,
  step,
  headers,
  fetchTarget,
  runGit,
  tryGit,
}) {
  let tip = signedParent1;
  if (step.mergePrep.restore.length > 0) {
    const trailers = (step.message.body || "")
      .split(/\r?\n/)
      .filter((line) => /^(?:Signed-off-by|Co-authored-by): \S/i.test(line))
      .join("\n");
    const prepMessage = trailers
      ? { headline: "Prepare merge of " + signedParent2.slice(0, 7), body: trailers }
      : { headline: "Prepare merge of " + signedParent2.slice(0, 7) };
    const prepCommit = await createCommitOnBranch(
      githubRepo.full,
      tempBranch,
      signedParent1,
      prepMessage,
      step.mergePrep.prepChanges,
      headers,
    );
    warnSignOffIfMismatched(prepCommit.oid, prepCommit.author, prepMessage);
    tip = prepCommit.oid;
  }

  const fullMessage = step.message.body
    ? step.message.headline + "\n\n" + step.message.body
    : step.message.headline;
  const mergeResult = await mergeBranchOnGitHub(
    githubRepo.owner,
    githubRepo.name,
    tempBranch,
    signedParent2,
    fullMessage,
    headers,
  );
  if (mergeResult === null) {
    throw new Error("GitHub reported " + tip + " already contains " + signedParent2);
  }
  const mergeOid = mergeResult.sha;
  warnSignOffIfMismatched(mergeOid, mergeResult.author, step.message);

  runGit("fetch", "--no-tags", "--refmap=", fetchTarget, "refs/heads/" + tempBranch);
  const fetchedTip = tryGit("rev-parse", "FETCH_HEAD");
  const fetchedP1 = tryGit("rev-parse", "FETCH_HEAD^1");
  const fetchedP2 = tryGit("rev-parse", "FETCH_HEAD^2");
  if (fetchedTip !== mergeOid || fetchedP1 !== tip || fetchedP2 !== signedParent2) {
    throw new Error("GitHub merge commit " + mergeOid + " does not have the expected parents");
  }

  const fetchedTree = tryGit("rev-parse", "FETCH_HEAD^{tree}");
  if (fetchedTree === step.treeOid) {
    return mergeOid;
  }

  const resolveChanges = diffTreeChanges("FETCH_HEAD", step.oid, runGit);
  const resolution = await createCommitOnBranch(
    githubRepo.full,
    tempBranch,
    mergeOid,
    step.message.body
      ? {
          headline:
            step.mergePrep.restore.length > 0
              ? step.message.headline + " (resolve conflicts)"
              : step.message.headline,
          body: step.message.body,
        }
      : {
          headline:
            step.mergePrep.restore.length > 0
              ? step.message.headline + " (resolve conflicts)"
              : step.message.headline,
        },
    resolveChanges,
    headers,
  );
  warnSignOffIfMismatched(resolution.oid, resolution.author, step.message);
  runGit("fetch", "--no-tags", "--refmap=", fetchTarget, "refs/heads/" + tempBranch);
  if (tryGit("rev-parse", "FETCH_HEAD^{tree}") !== step.treeOid) {
    throw new Error("GitHub merge resolution " + resolution.oid + " tree differs from local merge");
  }
  return resolution.oid;
}

function prepareMergeReplay(parent1, parent2, mergeOid, mergeTreeOid, runGit, tryGit, gitBaseArgs) {
  let restore = [];
  let mergeParent = parent1;
  const cleanTree = tryMergeTree(parent1, parent2, gitBaseArgs);
  if (cleanTree === null) {
    const mergeBase = tryGit("merge-base", parent1, parent2);
    if (!mergeBase) {
      throw new Error(
        "could not find merge-base for merge commit " +
          mergeOid.slice(0, 7) +
          "; fetch shared history before pushing",
      );
    }
    const theirFiles = new Set(diffNameOnly(mergeBase, parent2, runGit));
    const theirDirs = new Set([...theirFiles].flatMap(ancestors));
    const overlap = diffNameOnly(mergeBase, parent1, runGit).filter(
      (file) =>
        theirFiles.has(file) ||
        theirDirs.has(file) ||
        ancestors(file).some((dir) => theirFiles.has(dir)),
    );
    if (overlap.length > 0) {
      const restored = new Set(overlap);
      restore = parseRawDiff(
        runGit(
          "diff-tree",
          "--no-commit-id",
          "--no-renames",
          "--raw",
          "--no-abbrev",
          "-r",
          "-z",
          parent1,
          mergeBase,
        ),
      ).filter((entry) => restored.has(entry.path));
      mergeParent = localCommit(
        treeWith(parent1, restore, runGit, gitBaseArgs),
        parent1,
        gitBaseArgs,
      );
    }
  }
  const prepChanges = changesFromRawEntries(restore, (entry) =>
    runGit("cat-file", "blob", entry.newSha),
  );
  const expectedTree = tryMergeTree(mergeParent, parent2, gitBaseArgs);
  if (expectedTree === null) {
    throw new Error(
      "cannot publish merge commit " +
        mergeOid.slice(0, 7) +
        " with signed commits: GitHub's merge would still conflict after restoring overlapping paths",
    );
  }
  if (expectedTree !== mergeTreeOid) {
    diffTreeChanges(expectedTree, mergeTreeOid, runGit);
  }
  return { restore, prepChanges };
}

function fetchAndVerifySingleDirect(fetchTarget, branch, signedOid, localTree, runGit) {
  runGit("fetch", "--no-tags", "--refmap=", fetchTarget, "refs/heads/" + branch);
  const fetchedOid = runGit("rev-parse", "FETCH_HEAD").toString().trim();
  const fetchedTree = runGit("rev-parse", "FETCH_HEAD^{tree}").toString().trim();
  if (fetchedOid !== signedOid || fetchedTree !== localTree) {
    throw new Error(
      "GitHub created commit " +
        signedOid +
        " on " +
        branch +
        ", but its tree differs from the local commit tree; local refs were left unchanged",
    );
  }
}

function findSignedCommitOids(oids, gitBaseArgs) {
  if (oids.length === 0) return [];
  const batch = execFileSync(REAL_GIT, [...gitBaseArgs, "cat-file", "--batch"], {
    input: oids.join("\n") + "\n",
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: Infinity,
  });
  const signed = [];
  let offset = 0;
  for (let i = 0; i < oids.length && offset < batch.length; i += 1) {
    const headerEnd = batch.indexOf(10, offset);
    if (headerEnd === -1) break;
    const meta = batch.subarray(offset, headerEnd).toString("utf8").split(" ");
    const oid = meta[0];
    const type = meta[1];
    const size = Number.parseInt(meta[2] || "0", 10);
    offset = headerEnd + 1;
    if (type !== "commit" || !Number.isFinite(size)) continue;
    const content = batch.subarray(offset, offset + size).toString("utf8");
    offset += size + 1;
    const split = content.indexOf("\n\n");
    const commitHeader = split === -1 ? content : content.slice(0, split);
    if (/^gpgsig /m.test(commitHeader)) {
      signed.push(oid);
    }
  }
  return signed;
}

function buildRefUpdates(activePlans, published, gitBaseArgs) {
  return activePlans.map((plan) => {
    const signedOid = published.get(plan.localOid) || plan.localOid;
    const needsForce =
      plan.remoteOid !== null && !isLocalAncestor(plan.remoteOid, signedOid, gitBaseArgs);
    if (needsForce && !plan.forced) {
      throw new Error(
        "! [rejected] " +
          plan.src +
          " -> " +
          plan.dstBranch +
          " (non-fast-forward; refusing forced update without --force or --force-with-lease)",
      );
    }
    const update = {
      name: "refs/heads/" + plan.dstBranch,
      afterOid: signedOid,
      force: needsForce,
    };
    if (plan.useCompareAndSwap) {
      update.beforeOid = plan.expectedRemoteOid;
    }
    return update;
  });
}

function reconcileLocalRefs(plans, published, remoteName, isNamedRemote, runGit, tryGit) {
  for (const plan of plans) {
    const signedOid = published.get(plan.localOid) || plan.localOid;
    if (plan.localBranch) {
      const currentRefOid = tryGit("rev-parse", "--verify", "refs/heads/" + plan.localBranch);
      if (currentRefOid === plan.localOid && signedOid !== plan.localOid) {
        runGit(
          "update-ref",
          "-m",
          "gh-signed-push: synced signed commit",
          "refs/heads/" + plan.localBranch,
          signedOid,
          plan.localOid,
        );
      }
    }
    if (isNamedRemote) {
      runGit("update-ref", "refs/remotes/" + remoteName + "/" + plan.dstBranch, signedOid);
    }
  }
}

function topoSortCommits(order, commitParents) {
  const inSet = new Set(order);
  const visited = new Set();
  const sorted = [];
  const visit = (oid) => {
    if (visited.has(oid)) return;
    visited.add(oid);
    for (const parent of commitParents.get(oid) || []) {
      if (inSet.has(parent)) visit(parent);
    }
    sorted.push(oid);
  };
  for (const oid of order) {
    visit(oid);
  }
  return sorted;
}

function applyUpstreamConfig(plans, remoteName, isNamedRemote, setUpstream, runGit) {
  if (!setUpstream || !isNamedRemote) return;
  for (const plan of plans) {
    if (!plan.localBranch) continue;
    runGit("branch", "--set-upstream-to=" + remoteName + "/" + plan.dstBranch, plan.localBranch);
  }
}

function parseGitCommand(args) {
  const gitBaseArgs = [];
  let hasPushOption = false;
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--") {
      return { isPush: false, hasPushOption, gitBaseArgs, pushArgs: [] };
    }
    if (
      arg === "-C" ||
      arg === "-c" ||
      arg === "--git-dir" ||
      arg === "--work-tree" ||
      arg === "--namespace" ||
      arg === "--super-prefix" ||
      arg === "--config-env" ||
      arg === "--attr-source"
    ) {
      const next = args[i + 1];
      if (next === undefined) {
        fail("option " + arg + " requires a value");
      }
      if (arg === "-c" && /^push\.pushoption=/i.test(next)) {
        hasPushOption = true;
      } else {
        gitBaseArgs.push(arg, next);
      }
      i += 2;
      continue;
    }
    if (arg.startsWith("-c") && arg.length > 2) {
      const value = arg.slice(2);
      if (/^push\.pushoption=/i.test(value)) {
        hasPushOption = true;
      } else {
        gitBaseArgs.push(arg);
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      gitBaseArgs.push(arg);
      i += 1;
      continue;
    }
    return {
      isPush: arg === "push",
      hasPushOption,
      gitBaseArgs,
      pushArgs: args.slice(i + 1),
    };
  }
  return { isPush: false, hasPushOption, gitBaseArgs, pushArgs: [] };
}

function parsePushArgs(args) {
  const parsed = {
    force: false,
    bareLease: false,
    leases: new Map(),
    forceIfIncludes: false,
    atomic: false,
    setUpstream: false,
    dryRun: false,
    deleteFlag: false,
    tagsFlag: false,
    followTags: false,
    all: false,
    mirror: false,
    prune: false,
    quiet: false,
    hasPushOption: false,
    remote: null,
    refspecs: [],
  };
  const positionals = [];
  let endOptions = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (endOptions || !arg.startsWith("-") || arg === "-") {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      endOptions = true;
      continue;
    }
    if (arg === "-f" || arg === "--force") {
      parsed.force = true;
    } else if (arg === "--force-with-lease") {
      parsed.bareLease = true;
    } else if (arg === "--no-force-with-lease") {
      parsed.bareLease = false;
      parsed.leases.clear();
    } else if (arg.startsWith("--force-with-lease=")) {
      const raw = arg.slice("--force-with-lease=".length);
      if (!raw) {
        parsed.bareLease = true;
      } else {
        const colon = raw.indexOf(":");
        if (colon === -1) {
          parsed.leases.set(normalizeBranchRef(raw), { expect: null });
        } else {
          const ref = normalizeBranchRef(raw.slice(0, colon));
          const expect = raw.slice(colon + 1);
          parsed.leases.set(ref, { expect });
        }
      }
    } else if (arg === "--force-if-includes") {
      parsed.forceIfIncludes = true;
    } else if (arg === "--no-force-if-includes") {
      parsed.forceIfIncludes = false;
    } else if (arg === "--atomic") {
      parsed.atomic = true;
    } else if (arg === "--no-atomic") {
      parsed.atomic = false;
    } else if (arg === "-u" || arg === "--set-upstream") {
      parsed.setUpstream = true;
    } else if (arg === "-n" || arg === "--dry-run") {
      parsed.dryRun = true;
    } else if (arg === "-d" || arg === "--delete") {
      parsed.deleteFlag = true;
    } else if (arg === "--tags") {
      parsed.tagsFlag = true;
    } else if (arg === "--follow-tags") {
      parsed.followTags = true;
    } else if (arg === "--all") {
      parsed.all = true;
    } else if (arg === "--mirror") {
      parsed.mirror = true;
    } else if (arg === "--prune") {
      parsed.prune = true;
    } else if (arg === "-q" || arg === "--quiet") {
      parsed.quiet = true;
    } else if (
      arg === "-o" ||
      arg === "--push-option" ||
      arg.startsWith("--push-option=") ||
      arg.startsWith("-o")
    ) {
      parsed.hasPushOption = true;
      if (arg === "-o" || arg === "--push-option") i += 1;
    } else if (
      arg === "--no-verify" ||
      arg === "--verify" ||
      arg === "-v" ||
      arg === "--verbose" ||
      arg === "--progress" ||
      arg === "--no-progress" ||
      arg === "--porcelain" ||
      arg === "--no-signed" ||
      arg.startsWith("--signed") ||
      arg === "-4" ||
      arg === "--ipv4" ||
      arg === "-6" ||
      arg === "--ipv6"
    ) {
      continue;
    } else if (arg.startsWith("--repo=")) {
      parsed.remote = arg.slice("--repo=".length) || null;
      if (!parsed.remote) fail("--repo requires a value");
    } else if (arg === "--repo") {
      parsed.remote = args[++i] || null;
      if (!parsed.remote) fail("--repo requires a value");
    } else if (/^-[funqvd46]+$/.test(arg)) {
      for (const flag of arg.slice(1)) {
        if (flag === "f") parsed.force = true;
        else if (flag === "u") parsed.setUpstream = true;
        else if (flag === "n") parsed.dryRun = true;
        else if (flag === "q") parsed.quiet = true;
        else if (flag === "d") parsed.deleteFlag = true;
      }
    } else {
      fail("unsupported git push option: " + arg);
    }
  }
  if (parsed.remote === null && positionals.length > 0) {
    parsed.remote = positionals[0];
    parsed.refspecs = positionals.slice(1);
  } else {
    parsed.refspecs = positionals;
  }
  return parsed;
}

function normalizeBranchRef(ref) {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

function matchLease(dstBranch, parsed) {
  if (parsed.leases.has(dstBranch)) return parsed.leases.get(dstBranch);
  if (parsed.bareLease) return { expect: null };
  return null;
}

function resolveRemoteName(explicitRemote, tryGit) {
  if (explicitRemote) return explicitRemote;
  const currentBranch = tryGit("symbolic-ref", "--quiet", "--short", "HEAD");
  if (currentBranch) {
    const pushRemote = tryGit("config", "--get", "branch." + currentBranch + ".pushRemote");
    if (pushRemote) return pushRemote;
  }
  const pushDefault = tryGit("config", "--get", "remote.pushDefault");
  if (pushDefault) return pushDefault;
  if (currentBranch) {
    const branchRemote = tryGit("config", "--get", "branch." + currentBranch + ".remote");
    if (branchRemote) return branchRemote;
  }
  return "origin";
}

function resolvePushRemote(remoteName, tryGit) {
  const configuredFetchUrl = tryGit("config", "--get", "remote." + remoteName + ".url");
  const isNamedRemote = configuredFetchUrl !== null;
  const configuredPushUrl = isNamedRemote
    ? tryGit("config", "--get", "remote." + remoteName + ".pushurl")
    : null;
  const resolvedPushUrl = isNamedRemote
    ? tryGit("remote", "get-url", "--push", remoteName)
    : remoteName;
  const resolvedFetchUrl = isNamedRemote ? tryGit("remote", "get-url", remoteName) : null;

  const pushRewrittenToOtherHost =
    !configuredPushUrl &&
    Boolean(resolvedPushUrl) &&
    resolvedPushUrl !== resolvedFetchUrl &&
    /^(?:https?|ssh|git):\/\/|^[^/\s]+@[^:\s]+:/i.test(resolvedPushUrl) &&
    parseGitHubRemote(resolvedPushUrl) === null;

  let candidates;
  if (configuredPushUrl) {
    candidates = [resolvedPushUrl, configuredPushUrl];
  } else if (pushRewrittenToOtherHost) {
    candidates = [resolvedPushUrl];
  } else {
    candidates = [resolvedPushUrl, resolvedFetchUrl, configuredFetchUrl, remoteName];
  }

  const uniqueCandidates = [...new Set(candidates.filter(Boolean))];
  const githubUrl = uniqueCandidates.find((url) => parseGitHubRemote(url) !== null) ?? null;
  const githubRepo = githubUrl ? parseGitHubRemote(githubUrl) : null;
  const hasDistinctPushUrl = Boolean(
    isNamedRemote &&
    resolvedPushUrl &&
    ((configuredPushUrl && configuredPushUrl !== configuredFetchUrl) ||
      resolvedPushUrl !== resolvedFetchUrl),
  );
  const fetchTarget =
    !isNamedRemote || hasDistinctPushUrl ? resolvedPushUrl || remoteName : remoteName;

  return {
    isNamedRemote,
    githubRepo,
    remoteUrl: githubUrl || uniqueCandidates[0] || remoteName,
    fetchTarget,
  };
}

function parseGitHubRemote(url) {
  const trimmed = url.trim();
  const scp =
    /^(?:[^@\s]+@)?github\.com:([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?$/i.exec(
      trimmed,
    );
  if (scp) {
    return { owner: scp[1], name: scp[2], full: scp[1] + "/" + scp[2] };
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "ssh:") &&
      parsed.hostname.toLowerCase() === "github.com"
    ) {
      const match = /^\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(
        parsed.pathname,
      );
      if (match) {
        return { owner: match[1], name: match[2], full: match[1] + "/" + match[2] };
      }
    }
  } catch {}
  return null;
}

function resolveRefspecs(rawRefspecs, remoteName, isNamedRemote, tryGit) {
  const currentBranch = tryGit("symbolic-ref", "--quiet", "--short", "HEAD");
  let effectiveRefspecs = rawRefspecs;
  if (effectiveRefspecs.length === 0 && isNamedRemote) {
    const configuredPush = tryGit("config", "--get-all", "remote." + remoteName + ".push");
    if (configuredPush) {
      effectiveRefspecs = configuredPush
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
  }
  if (effectiveRefspecs.length === 0) {
    const pushDefault = (tryGit("config", "--get", "push.default") || "simple").toLowerCase();
    if (pushDefault === "nothing") {
      fail("push.default is set to 'nothing'; specify a refspec explicitly");
    }
    if (!currentBranch) {
      fail(
        "you are not currently on a branch; specify a destination branch such as git push origin HEAD:<branch>",
      );
    }
    let dstBranch = currentBranch;
    const branchRemote = tryGit("config", "--get", "branch." + currentBranch + ".remote");
    const merge = tryGit("config", "--get", "branch." + currentBranch + ".merge");
    const upstreamBranch = merge && merge.startsWith("refs/heads/") ? merge.slice(11) : null;
    if (pushDefault === "upstream" || pushDefault === "tracking") {
      if (upstreamBranch) {
        dstBranch = upstreamBranch;
      }
    } else if (
      pushDefault === "simple" &&
      upstreamBranch &&
      branchRemote === remoteName &&
      upstreamBranch !== currentBranch
    ) {
      fail(
        "the upstream branch of your current branch (" +
          upstreamBranch +
          ") does not match the name of your current branch (" +
          currentBranch +
          "); specify a refspec explicitly",
      );
    }
    return [
      {
        kind: "branch",
        force: false,
        src: "refs/heads/" + currentBranch,
        dstBranch,
        localBranch: currentBranch,
      },
    ];
  }

  return effectiveRefspecs.map((token) => {
    let force = false;
    let raw = token;
    if (raw.startsWith("+")) {
      force = true;
      raw = raw.slice(1);
    }
    if (raw.includes("*")) {
      fail("wildcard refspecs are not supported by signed push: " + token);
    }
    const colon = raw.indexOf(":");
    if (colon !== -1) {
      const src = raw.slice(0, colon);
      const dst = raw.slice(colon + 1);
      if (!src) {
        return { kind: "delete", force, dst };
      }
      if (!dst) {
        fail("invalid refspec: " + token);
      }
      if (dst.startsWith("refs/tags/")) {
        return { kind: "tag", force, src, dst };
      }
      if (dst.startsWith("refs/") && !dst.startsWith("refs/heads/")) {
        fail("signed push supports refs/heads/* branches only (got " + dst + ")");
      }
      const dstBranch = normalizeBranchRef(dst);
      let localBranch = null;
      if ((src === "HEAD" || src === "@") && currentBranch) {
        localBranch = currentBranch;
      } else if (src.startsWith("refs/heads/")) {
        localBranch = src.slice("refs/heads/".length);
      } else if (tryGit("rev-parse", "--verify", "refs/heads/" + src) !== null) {
        localBranch = src;
      }
      return { kind: "branch", force, src: src === "@" ? "HEAD" : src, dstBranch, localBranch };
    }

    if (raw === "HEAD" || raw === "@") {
      if (!currentBranch) {
        fail(
          "detached HEAD cannot be pushed without a destination branch; use git push origin HEAD:<branch>",
        );
      }
      return {
        kind: "branch",
        force,
        src: "refs/heads/" + currentBranch,
        dstBranch: currentBranch,
        localBranch: currentBranch,
      };
    }
    if (raw.startsWith("refs/tags/")) {
      return { kind: "tag", force, src: raw, dst: raw };
    }
    if (raw.startsWith("refs/") && !raw.startsWith("refs/heads/")) {
      fail("signed push supports refs/heads/* branches only (got " + raw + ")");
    }
    const branchName = normalizeBranchRef(raw);
    const hasLocalBranch = tryGit("rev-parse", "--verify", "refs/heads/" + branchName) !== null;
    if (!hasLocalBranch && tryGit("rev-parse", "--verify", "refs/tags/" + raw) !== null) {
      return { kind: "tag", force, src: "refs/tags/" + raw, dst: "refs/tags/" + raw };
    }
    return {
      kind: "branch",
      force,
      src: hasLocalBranch ? "refs/heads/" + branchName : raw,
      dstBranch: branchName,
      localBranch: hasLocalBranch ? branchName : null,
    };
  });
}

async function resolveRepoAndRefs(owner, name, refspecs, headers) {
  const varDecls = ["$owner: String!", "$name: String!"];
  const refFields = [];
  const variables = { owner, name };
  for (let i = 0; i < refspecs.length; i += 1) {
    varDecls.push("$r" + i + ": String!");
    refFields.push("b" + i + ": ref(qualifiedName: $r" + i + ") { target { oid } }");
    variables["r" + i] = "refs/heads/" + refspecs[i].dstBranch;
  }
  const query =
    "query ResolvePushRefs(" +
    varDecls.join(", ") +
    ") { repository(owner: $owner, name: $name) { id " +
    refFields.join(" ") +
    " } }";
  const payload = await graphql(query, variables, headers, "GitHub ref lookup failed");
  const repository = payload.data?.repository;
  if (!repository?.id) {
    throw new Error("GitHub repository not found: " + owner + "/" + name);
  }
  const remoteOids = refspecs.map((_, i) => repository["b" + i]?.target?.oid ?? null);
  return {
    repositoryId: repository.id,
    remoteOids,
  };
}

async function inspectRemoteCommits(owner, name, oids, headers) {
  const results = new Map();
  const batchSize = 50;
  for (let start = 0; start < oids.length; start += batchSize) {
    const batch = oids.slice(start, start + batchSize);
    const varDecls = ["$owner: String!", "$name: String!"];
    const fields = [];
    const variables = { owner, name };
    for (let i = 0; i < batch.length; i += 1) {
      varDecls.push("$o" + i + ": GitObjectID!");
      fields.push(
        "o" + i + ": object(oid: $o" + i + ") { ... on Commit { oid signature { isValid } } }",
      );
      variables["o" + i] = batch[i];
    }
    const query =
      "query InspectCommits(" +
      varDecls.join(", ") +
      ") { repository(owner: $owner, name: $name) { " +
      fields.join(" ") +
      " } }";
    const payload = await graphql(query, variables, headers, "GitHub commit lookup failed");
    const repository = payload.data?.repository;
    if (!repository) {
      throw new Error("GitHub repository not found: " + owner + "/" + name);
    }
    for (let i = 0; i < batch.length; i += 1) {
      const obj = repository["o" + i];
      results.set(batch[i], {
        exists: Boolean(obj?.oid),
        verified: obj?.signature?.isValid === true,
      });
    }
  }
  return results;
}

async function createCommitOnBranch(
  repoFull,
  branchName,
  expectedHeadOid,
  message,
  changes,
  headers,
) {
  const query =
    "mutation CreateCommitOnBranch($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid url author { name email } } } }";
  const input = {
    branch: { repositoryNameWithOwner: repoFull, branchName },
    expectedHeadOid,
    message,
  };
  if (changes.additions.length > 0 || changes.deletions.length > 0) {
    input.fileChanges = changes;
  }
  const payload = await graphql(query, { input }, headers, "GitHub commit failed");
  const commit = payload.data?.createCommitOnBranch?.commit;
  if (!commit?.oid) {
    throw new Error("GitHub commit returned no oid");
  }
  return { oid: commit.oid, author: commit.author ?? null };
}

async function updateRefsAtomically(repositoryId, refUpdates, headers) {
  const query =
    "mutation UpdateRefs($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }";
  await graphql(
    query,
    { input: { repositoryId, refUpdates } },
    headers,
    "GitHub ref update failed",
  );
}

async function mergeBranchOnGitHub(owner, name, base, head, commitMessage, headers) {
  const body = { base, head };
  if (commitMessage) body.commit_message = commitMessage;
  const response = await fetch(API + "/repos/" + owner + "/" + name + "/merges", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      "GitHub merge failed for " +
        head +
        " into " +
        base +
        ": " +
        (payload.message || response.status),
    );
  }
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
  return { sha: payload.sha, author: payload.commit?.author ?? null };
}

async function graphql(query, variables, headers, label) {
  const response = await fetch(API + "/graphql", {
    method: "POST",
    headers,
    body: JSON.stringify({ query, variables }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.errors?.length) {
    throw new Error(
      label +
        ": " +
        (payload.errors?.map((item) => item.message).join("; ") ||
          payload.message ||
          response.status),
    );
  }
  return payload;
}

async function requestJson(method, pathname, body, headers) {
  const response = await fetch(API + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      "GitHub " + method + " " + pathname + " failed: " + (payload.message || response.status),
    );
  }
  return payload;
}

function formatCommitMessage(rawMessage, coAuthorTrailer) {
  const normalized = rawMessage.replace(/\r\n/g, "\n").trimEnd();
  const firstNewline = normalized.indexOf("\n");
  const headline = firstNewline === -1 ? normalized : normalized.slice(0, firstNewline);
  let body = firstNewline === -1 ? "" : normalized.slice(firstNewline + 1).replace(/^\n+/, "");
  if (coAuthorTrailer) {
    body = withCommitTrailer(body, coAuthorTrailer);
  }
  return body ? { headline, body } : { headline };
}

function withCommitTrailer(body, trailer) {
  const lines = body.split(/\r?\n/).map((line) => line.trim().toLowerCase());
  if (lines.includes(trailer.toLowerCase())) return body;
  const trimmed = body.trimEnd();
  if (!trimmed) return trailer;
  const paragraphs = trimmed.split(/\r?\n[ \t]*\r?\n/);
  const last = paragraphs.at(-1).split(/\r?\n/);
  const extendsTrailers = last.every((line) => TRAILER_LINE.test(line));
  return trimmed + (extendsTrailers ? "\n" : "\n\n") + trailer;
}

function warnSignOffIfMismatched(oid, author, message) {
  if (!author?.email || !message.body) return;
  const trailers = [];
  for (const match of message.body.matchAll(SIGN_OFF_LINE)) {
    trailers.push({ name: match[1] || "", email: match[2] || "" });
  }
  if (trailers.length === 0) return;
  const authorEmail = author.email.toLowerCase();
  if (trailers.some((trailer) => trailer.email.toLowerCase() === authorEmail)) return;
  const identity = (author.name || "") + " <" + author.email + ">";
  const found = trailers.map((trailer) => "<" + trailer.email + ">").join(", ");
  process.stderr.write(
    "gh-signed-push: sign-off mismatch on " +
      oid +
      ": GitHub recorded " +
      identity +
      " as author, but Signed-off-by names " +
      found +
      ". Use: Signed-off-by: " +
      identity +
      "\n",
  );
}

function diffTreeChanges(baseRef, targetRef, runGit) {
  const raw = runGit(
    "diff-tree",
    "--no-commit-id",
    "--no-renames",
    "--raw",
    "--no-abbrev",
    "-r",
    "-z",
    baseRef,
    targetRef,
  );
  return changesFromRawEntries(parseRawDiff(raw), (entry) =>
    runGit("cat-file", "blob", entry.newSha),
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
            "); signed push adds non-executable regular files and edits regular files without changing their mode. Use a local signing key for new executable files, symlinks, submodules, or mode changes.",
        );
      }
      additions.push({ path: entry.path, contents: readContents(entry).toString("base64") });
    } else if (entry.status === "D") {
      deletions.push({ path: entry.path });
    } else if (entry.status === "U") {
      throw new Error("unmerged path: " + entry.path);
    } else {
      throw new Error("unsupported diff status " + entry.status + " for " + entry.path);
    }
  }
  return { additions, deletions };
}

function parseRawDiff(output) {
  const tokens = output.toString().split("\0").filter(Boolean);
  const entries = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const [oldMode, newMode, , newSha, status] = tokens[index].slice(1).split(" ");
    const file = tokens[index + 1];
    if (!status || !file) throw new Error("unexpected git diff-tree output");
    entries.push({ oldMode, newMode, newSha, status, path: file });
  }
  return entries;
}

function diffNameOnly(fromRef, toRef, runGit) {
  return runGit(
    "diff-tree",
    "--no-commit-id",
    "--no-renames",
    "--name-only",
    "-r",
    "-z",
    fromRef,
    toRef,
  )
    .toString()
    .split("\0")
    .filter(Boolean);
}

function ancestors(file) {
  const parts = file.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

function treeWith(base, entries, runGit, gitBaseArgs) {
  const indexFile = runGit(
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "gh-signed-push-index-" + crypto.randomBytes(4).toString("hex"),
  )
    .toString()
    .trim();
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  const input = entries
    .map(
      (entry) =>
        (entry.status === "D" ? "0 " + ZERO_OID : entry.newMode + " " + entry.newSha) +
        "\t" +
        entry.path +
        "\0",
    )
    .join("");
  try {
    execFileSync(REAL_GIT, [...gitBaseArgs, "read-tree", base], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    execFileSync(REAL_GIT, [...gitBaseArgs, "update-index", "-z", "--index-info"], {
      env,
      input,
      stdio: ["pipe", "ignore", "pipe"],
    });
    return execFileSync(REAL_GIT, [...gitBaseArgs, "write-tree"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })
      .toString()
      .trim();
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

function localCommit(tree, parent, gitBaseArgs) {
  const identity = {
    GIT_AUTHOR_NAME: "gh-signed-push",
    GIT_AUTHOR_EMAIL: "gh-signed-push@localhost",
    GIT_COMMITTER_NAME: "gh-signed-push",
    GIT_COMMITTER_EMAIL: "gh-signed-push@localhost",
  };
  return execFileSync(
    REAL_GIT,
    [...gitBaseArgs, "commit-tree", "--no-gpg-sign", tree, "-p", parent, "-m", "prepare merge"],
    { env: { ...process.env, ...identity }, stdio: ["ignore", "pipe", "pipe"] },
  )
    .toString()
    .trim();
}

function tryMergeTree(left, right, gitBaseArgs) {
  try {
    return execFileSync(REAL_GIT, [...gitBaseArgs, "merge-tree", "--write-tree", left, right], {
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

function isLocalAncestor(ancestor, descendant, gitBaseArgs) {
  if (!ancestor || !descendant) return false;
  if (ancestor === descendant) return true;
  const result = spawnSync(
    REAL_GIT,
    [...gitBaseArgs, "merge-base", "--is-ancestor", ancestor, descendant],
    { stdio: "ignore" },
  );
  return result.status === 0;
}

function refPath(branch) {
  return ["heads", ...branch.split("/")].map(encodeURIComponent).join("/");
}

function printPushSummary(remoteUrl, plans, published, gitBaseArgs) {
  process.stderr.write("To " + remoteUrl + "\n");
  for (const plan of plans) {
    const signedOid = published.get(plan.localOid) || plan.localOid;
    const label = (plan.localBranch || plan.src) + " -> " + plan.dstBranch;
    if (plan.remoteOid === null) {
      process.stderr.write(" * [new branch]      " + label + "\n");
    } else if (!isLocalAncestor(plan.remoteOid, signedOid, gitBaseArgs)) {
      process.stderr.write(
        " + " +
          plan.remoteOid.slice(0, 7) +
          "..." +
          signedOid.slice(0, 7) +
          " " +
          label +
          " (forced update)\n",
      );
    } else {
      process.stderr.write(
        "   " + plan.remoteOid.slice(0, 7) + ".." + signedOid.slice(0, 7) + "  " + label + "\n",
      );
    }
  }
}

function printDryRunSummary(remoteUrl, plans, commitCount) {
  process.stderr.write("To " + remoteUrl + " (dry run, " + commitCount + " commits to sign)\n");
  for (const plan of plans) {
    const label = (plan.localBranch || plan.src) + " -> " + plan.dstBranch;
    if (plan.remoteOid === null) {
      process.stderr.write(" * [new branch]      " + label + "\n");
    } else if (plan.forced) {
      process.stderr.write(
        " + " + plan.remoteOid.slice(0, 7) + "..." + plan.localOid.slice(0, 7) + " " + label + "\n",
      );
    } else {
      process.stderr.write(
        "   " + plan.remoteOid.slice(0, 7) + ".." + plan.localOid.slice(0, 7) + "  " + label + "\n",
      );
    }
  }
}

function resolveRealGit() {
  if (process.env.EVE_GIT_REAL) return process.env.EVE_GIT_REAL;
  if (fs.existsSync("/usr/bin/git")) return "/usr/bin/git";
  const selfDir = path.dirname(path.resolve(process.argv[1] || ""));
  const shimDir = path.join(selfDir, "git-signed");
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const resolved = path.resolve(dir);
    if (resolved === selfDir || resolved === shimDir) continue;
    const candidate = path.join(resolved, "git");
    if (fs.existsSync(candidate)) return candidate;
  }
  return "/usr/bin/git";
}

function passthroughRealGit(args) {
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.EVE_GIT_SIGNED_PUSH;
  const result = spawnSync(REAL_GIT, args, { env, stdio: "inherit" });
  if (result.error) {
    fail(result.error.message);
  }
  process.exit(result.status ?? 1);
}

function fail(message) {
  process.stderr.write("gh-signed-push: " + message + "\n");
  process.exit(1);
}
