#!/usr/bin/env node
const childProcess = require("node:child_process");
const crypto = require("node:crypto");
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
if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(options.repo || ""))
  fail("--repo owner/name is required");
if (!options.branch) fail("--branch is required");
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

const events = [];
const publication = { branch: options.branch, destination: "not_attempted" };

main().then(
  () => reportStatus(true),
  async (error) => {
    await reportStatus(false);
    process.stderr.write(
      "gh-signed-commit: " + (error instanceof Error ? error.message : String(error)) + "\n",
    );
    process.exitCode = 1;
  },
);

async function reportStatus(completed) {
  if (completed ? !events.length : !events.length && publication.destination === "not_attempted")
    return;
  if (publication.destination === "unknown" && !("observed" in publication)) {
    const tip = await branchHead(options.branch).catch(() => undefined);
    publication.observed = tip;
    if (tip !== undefined) {
      if (tip === publication.before) publication.destination = "unchanged";
      else if (tip === publication.base) publication.destination = "base_created";
      else publication.destination = "changed";
    }
  }
  const ambiguous = events.some((event) => event.write && event.applied === "unknown");
  const next = completed
    ? "The command completed. Do not replay it; inspect any cleanup warning."
    : publication.destination === "published"
      ? "The remote write succeeded. Reconcile the local checkout; do not publish again."
      : publication.destination === "changed" || publication.destination === "unknown"
        ? "Compare the destination tip, parents and tree with the intended change before any retry."
        : publication.destination === "not_attempted"
          ? "The destination branch was not written. Read the events before retrying or choosing another approach."
          : ambiguous
            ? "A write outcome is unknown. Recheck the destination before retrying; a delayed write is possible."
            : "GitHub rejected or failed the operation without changing the destination. Read the reason before retrying or choosing another approach.";
  process.stderr.write(
    "gh-signed-commit-status: " +
      JSON.stringify({ ...publication, completed, events, next }) +
      "\n",
  );
}

function isTimeout(error) {
  return [error, error?.cause].some(
    (e) =>
      e?.name === "TimeoutError" ||
      /^(?:ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_[A-Z_]*TIMEOUT)$/u.test(e?.code ?? ""),
  );
}

function record(event) {
  events.push(event);
  return event;
}

async function github(operation, url, init) {
  const write =
    (init.method ?? "GET") !== "GET" &&
    !String(JSON.parse(init.body ?? "{}").query ?? "").startsWith("query ");
  let response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    let payload = {};
    if (response.status !== 204) {
      try {
        payload = await response.json();
      } catch (error) {
        if (response.ok || isTimeout(error)) throw error;
      }
    }
    const requestId = response.headers.get("x-github-request-id") ?? undefined;
    const errors = Array.isArray(payload?.errors) ? payload.errors : [];
    const timedOut =
      [408, 504].includes(response.status) ||
      errors.some((e) => e?.type === "TIMEOUT" || e?.extensions?.code === "TIMEOUT");
    if (timedOut || response.status >= 500) {
      const event = record({
        operation,
        write,
        kind: timedOut ? "timeout" : "server_error",
        status: response.status,
        requestId,
        applied: write ? "unknown" : false,
      });
      throw Object.assign(
        new Error(
          operation +
            " " +
            event.kind +
            " (" +
            response.status +
            (requestId ? ", request " + requestId : "") +
            ")" +
            (write ? "; the write may have been applied" : ""),
        ),
        { reported: true },
      );
    }
    if (write && (!response.ok || errors.length)) {
      record({
        operation,
        write,
        kind: "rejected",
        status: response.status,
        requestId,
        applied: false,
        reason: String(payload?.message || errors.map((e) => e?.message).join("; ")).trim(),
      });
    }
    return { response, payload };
  } catch (error) {
    if (error?.reported) throw error;
    const kind = isTimeout(error) ? "timeout" : response ? "invalid_response" : "connection";
    const requestId = response?.headers.get("x-github-request-id") ?? undefined;
    record({
      operation,
      write,
      kind,
      status: response?.status,
      requestId,
      applied: write ? "unknown" : false,
    });
    throw new Error(
      operation +
        " " +
        kind +
        (requestId ? " (request " + requestId + ")" : "") +
        (write ? "; the write may have been applied" : "") +
        ": " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
}

function execFileSync(command, args, settings) {
  try {
    return childProcess.execFileSync(command, args, settings);
  } catch (error) {
    if (error?.code === "ETIMEDOUT") {
      record({ operation: "git " + args[0], write: false, kind: "timeout", applied: false });
      throw Object.assign(new Error("git " + args[0] + " timed out"), { code: "ETIMEDOUT" });
    }
    throw error;
  }
}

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
  publication.stagedTree = git("write-tree").toString().trim();
  const resolved = await resolveBranchAndBase(options.branch, options.base);
  let head = resolved.branchHead;
  if (head === null) {
    if (resolved.baseHead === null) {
      throw new Error("base ref not found: " + (resolved.baseName || options.base || "default"));
    }
    Object.assign(publication, { destination: "unknown", before: null, base: resolved.baseHead });
    await request("POST", "/repos/" + owner + "/" + repo + "/git/refs", {
      ref: "refs/heads/" + options.branch,
      sha: resolved.baseHead,
    });
    head = resolved.baseHead;
  }

  Object.assign(publication, { destination: "unknown", before: head });
  const oid = await createCommitOnBranch(
    options.branch,
    head,
    commitMessage(options.message, options.body),
    changes,
  );
  Object.assign(publication, { destination: "published", oid });
  syncStagedCheckout(oid, publication.stagedTree);
  process.stdout.write(oid + "\n");
}

async function createCommitOnBranch(branchName, expectedHeadOid, message, changes) {
  const query =
    "mutation CreateCommitOnBranch($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid url } } }";
  const { response, payload } = await github("create commit on " + branchName, api + "/graphql", {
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
  Object.assign(publication, { destination: "unknown", before: head });
  const oid = await mergeBranchOnGitHub(
    options.branch,
    options.merge,
    options.body ? headline + "\n\n" + options.body : options.message,
  );
  if (oid === null) {
    process.stdout.write(head + "\n");
    return;
  }
  Object.assign(publication, { destination: "published", oid });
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
  const { response: remoteMerge } = await github(
    "check merge head",
    api + "/repos/" + owner + "/" + repo + "/commits/" + mergeHead,
    {
      headers,
    },
  );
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

  Object.assign(publication, { before: head, stagedTree, mergeHead });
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

  const temp = "gh-signed-commit/" + mergeHead.slice(0, 12) + "-" + crypto.randomUUID();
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
    Object.assign(publication, { destination: "unknown", before: head, oid });
    await request(
      "PATCH",
      "/repos/" + owner + "/" + repo + "/git/refs/" + refPath(options.branch),
      { sha: oid, force: false },
    );
    publication.destination = "published";
  } catch (error) {
    const now = await branchHead(options.branch).catch(() => undefined);
    publication.observed = now;
    if (oid !== null && now !== undefined)
      publication.destination = now === head ? "unchanged" : now === oid ? "published" : "changed";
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
    publication.destination = "published";
  } finally {
    const candidate = created ? head : await branchHead(temp).catch(() => undefined);
    if (candidate !== head && candidate !== null)
      process.stderr.write(
        "gh-signed-commit: could not confirm temporary branch ownership; check " +
          temp +
          " manually\n",
      );
    if (candidate === head) {
      const deleted = await github(
        "delete " + temp,
        api + "/repos/" + owner + "/" + repo + "/git/refs/" + refPath(temp),
        { method: "DELETE", headers },
      ).catch(() => null);
      if (!deleted || !deleted.response.ok)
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
  const { response, payload } = await github(
    "merge into " + base,
    api + "/repos/" + owner + "/" + repo + "/merges",
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    },
  );
  if (response.status === 204) return null;
  if (
    base === options.branch &&
    response.status === 409 &&
    /merge conflict/iu.test(payload.message ?? "")
  ) {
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
      "GitHub merge failed (" +
        response.status +
        "): " +
        (payload.message || response.status) +
        ([404, 422].includes(response.status)
          ? "; --merge takes a branch name or commit SHA that exists on GitHub, such as main rather than origin/main"
          : ""),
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
  } catch (error) {
    if (isTimeout(error)) throw error;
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
  } catch (error) {
    if (isTimeout(error)) throw error;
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
  } catch (error) {
    if (isTimeout(error)) throw error;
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
  const { response, payload } = await github("resolve branch", api + "/graphql", {
    method: "POST",
    headers,
    body: JSON.stringify({ query, variables }),
  });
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
  const { response, payload } = await github(
    "read " + branch,
    api + "/repos/" + owner + "/" + repo + "/git/ref/" + encodeURIComponent("heads/" + branch),
    { headers },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("GitHub ref lookup failed: " + response.status);
  return payload.object.sha;
}

async function request(method, path, body) {
  const { response, payload } = await github(method + " " + path, api + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok)
    throw new Error(
      "GitHub " +
        method +
        " " +
        path +
        " failed: " +
        response.status +
        ": " +
        (payload.message ?? ""),
    );
  return payload;
}

function git(...values) {
  return execFileSync("git", values, {
    stdio: ["ignore", "pipe", values[0] === "fetch" ? "pipe" : "inherit"],
    maxBuffer: Infinity,
    ...(values[0] === "fetch" && { timeout: 120_000, killSignal: "SIGKILL" }),
  });
}

function fail(message) {
  process.stderr.write("gh-signed-commit: " + message + "\n");
  process.exit(1);
}
