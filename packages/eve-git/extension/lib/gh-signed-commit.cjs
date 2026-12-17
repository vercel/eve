#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");

const args = process.argv.slice(2);
const options = { base: undefined, body: undefined, merge: undefined, signoff: false };
for (let i = 0; i < args.length; i += 1) {
  const value = args[i];
  if (value === "--repo") options.repo = args[++i];
  else if (value === "--branch") options.branch = args[++i];
  else if (value === "--base") options.base = args[++i];
  else if (value === "--merge") options.merge = args[++i];
  else if (value === "-s" || value === "--signoff") options.signoff = true;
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
if (options.message && /\r?\n/.test(options.message)) {
  const [firstLine, ...rest] = options.message.split(/\r?\n/);
  const extraBody = rest.join("\n").replace(/^\n+/, "").trimEnd();
  options.message = firstLine;
  if (extraBody) {
    if (!options.body) options.body = extraBody;
    else {
      const sep =
        isTrailerBlock(extraBody.split(/\r?\n[ \t]*\r?\n/).at(-1)) && isTrailerBlock(options.body)
          ? "\n"
          : "\n\n";
      options.body = extraBody + sep + options.body;
    }
  }
}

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
  const signOff = await prepareSignOff(options.message, inRepo, "staged changes are preserved");
  const resolved = await resolveBranchAndBase(options.branch, options.base);
  let head = resolved.branchHead;
  const branchExists = head !== null;
  if (!branchExists) {
    if (resolved.baseHead === null) {
      throw new Error("base ref not found: " + (resolved.baseName || options.base || "default"));
    }
    head = resolved.baseHead;
  }

  let oid;
  if (signOff === null) {
    if (!branchExists) {
      await request("POST", "/repos/" + owner + "/" + repo + "/git/refs", {
        ref: "refs/heads/" + options.branch,
        sha: head,
      });
    }
    oid = (
      await createCommitOnBranch(
        options.branch,
        head,
        commitMessage(options.message, options.body),
        changes,
      )
    ).oid;
  } else {
    oid = await publishWithTempBranch(
      head,
      branchExists,
      async (temp) => {
        const runCommit = async (body) => {
          const message = commitMessage(options.message, body);
          const result = await createCommitOnBranch(temp, head, message, changes);
          const author = requireAuthor(result);
          return {
            oid: result.oid,
            author,
            mismatch: findSignOffMismatch(
              [message.headline, message.body].filter(Boolean).join("\n"),
              author,
            ),
          };
        };
        const firstBody = signOff.auto
          ? withSignOff(options.body, signOff.candidate)
          : options.body;
        let res = await runCommit(firstBody);
        if (res.mismatch) {
          if (!signOff.auto) throw new Error(signOffMismatchError(res.mismatch, res.author));
          await resetTempBranch(temp, head);
          res = await runCommit(withSignOff(options.body, res.author));
          if (res.mismatch) throw new Error(signOffMismatchError(res.mismatch, res.author));
        }
        return res.oid;
      },
      "staged changes are preserved",
    );
  }
  syncStagedCheckout(oid, git("write-tree").toString().trim());
  process.stdout.write(oid + "\n");
}

async function createCommitOnBranch(branchName, expectedHeadOid, message, changes) {
  const query =
    "mutation CreateCommitOnBranch($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid url author { name email } } } }";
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
  const commit = payload.data?.createCommitOnBranch?.commit;
  if (!commit?.oid) throw new Error("GitHub commit returned no oid");
  return { oid: commit.oid, author: commit.author ?? null };
}

async function publishServerMerge(inRepo) {
  if (inRepo)
    assertGitQuiet(
      ["diff", "--cached", "--quiet"],
      "staged changes would be overwritten; commit or unstage them before running --merge",
    );
  const headline = options.message || "Merge " + options.merge + " into " + options.branch;
  const signOff = await prepareSignOff(headline, inRepo, "");
  const head = await branchHead(options.branch);
  if (head === null) throw new Error("branch not found: " + options.branch);
  const localHead = inRepo ? tryRevParse("HEAD") : null;
  let oid;
  if (signOff === null) {
    const result = await mergeBranchOnGitHub(
      options.branch,
      options.merge,
      options.body ? headline + "\n\n" + options.body : options.message,
      false,
    );
    if (result === null) {
      process.stdout.write(head + "\n");
      return;
    }
    oid = result.oid;
  } else {
    oid = await publishWithTempBranch(
      head,
      true,
      async (temp) => {
        const runMerge = async (body) => {
          const msg = body ? headline + "\n\n" + body : headline;
          const result = await mergeBranchOnGitHub(temp, options.merge, msg, false);
          if (result === null) return { alreadyMerged: true };
          const author = requireAuthor(result);
          return { oid: result.oid, author, mismatch: findSignOffMismatch(msg, author) };
        };
        const firstBody = signOff.auto
          ? withSignOff(options.body, signOff.candidate)
          : options.body;
        let res = await runMerge(firstBody);
        if (res.alreadyMerged) return null;
        if (res.mismatch) {
          if (!signOff.auto) throw new Error(signOffMismatchError(res.mismatch, res.author));
          await resetTempBranch(temp, head);
          res = await runMerge(withSignOff(options.body, res.author));
          if (res.alreadyMerged) return null;
          if (res.mismatch) throw new Error(signOffMismatchError(res.mismatch, res.author));
        }
        return res.oid;
      },
      "",
    );
    if (oid === null) {
      process.stdout.write(head + "\n");
      return;
    }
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
  const signOff = await prepareSignOff(headline, true, "the staged resolution is preserved");

  const oid = await publishWithTempBranch(
    head,
    true,
    async (temp) => {
      const buildCommits = async (body, allowRetry) => {
        let tip = head;
        if (restore.length > 0) {
          const trailers = [headline, body]
            .filter(Boolean)
            .join("\n")
            .split(/\r?\n/)
            .filter((line) => /^(?:Signed-off-by|Co-authored-by): \S/i.test(line))
            .join("\n");
          const prepMessage = commitMessage(
            "Prepare merge of " + label + " into " + options.branch,
            trailers,
          );
          const prepCommit = await createCommitOnBranch(temp, head, prepMessage, prep);
          if (signOff) {
            const author = requireAuthor(prepCommit);
            const mismatch =
              findSignOffMismatch(
                [prepMessage.headline, prepMessage.body].filter(Boolean).join("\n"),
                author,
              ) || findSignOffMismatch([headline, body].filter(Boolean).join("\n"), author);
            if (mismatch) {
              if (allowRetry) return { retryAuthor: author };
              throw new Error(signOffMismatchError(mismatch, author));
            }
          }
          tip = prepCommit.oid;
        }
        const mergeMessage = body ? headline + "\n\n" + body : headline;
        const mergeCommit = await mergeBranchOnGitHub(temp, mergeHead, mergeMessage, true);
        if (mergeCommit === null)
          throw new Error("GitHub reported " + tip + " already contains " + label);
        if (signOff) {
          const author = requireAuthor(mergeCommit);
          const mismatch = findSignOffMismatch(mergeMessage, author);
          if (mismatch) {
            if (allowRetry && restore.length === 0) return { retryAuthor: author };
            throw new Error(signOffMismatchError(mismatch, author));
          }
        }
        expectFetched(temp, mergeCommit.oid, tip, expectedTree, mergeHead);
        const resolve = stagedChanges("FETCH_HEAD");
        if (resolve.additions.length > 0 || resolve.deletions.length > 0) {
          const resolveMessage = commitMessage(
            restore.length > 0 ? headline + " (resolve conflicts)" : headline,
            body,
          );
          const resolution = await createCommitOnBranch(
            temp,
            mergeCommit.oid,
            resolveMessage,
            resolve,
          );
          if (signOff) {
            const author = requireAuthor(resolution);
            const mismatch = findSignOffMismatch(
              [resolveMessage.headline, resolveMessage.body].filter(Boolean).join("\n"),
              author,
            );
            if (mismatch) throw new Error(signOffMismatchError(mismatch, author));
          }
          expectFetched(temp, resolution.oid, mergeCommit.oid, stagedTree);
          return { oid: resolution.oid };
        }
        return { oid: mergeCommit.oid };
      };
      const firstBody = signOff?.auto ? withSignOff(options.body, signOff.candidate) : options.body;
      let built = await buildCommits(firstBody, Boolean(signOff?.auto));
      if (built.retryAuthor) {
        await resetTempBranch(temp, head);
        built = await buildCommits(withSignOff(options.body, built.retryAuthor), false);
      }
      return built.oid;
    },
    "the staged resolution is preserved",
  );
  for (const name of ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE"]) {
    fs.rmSync(git("rev-parse", "--git-path", name).toString().trim(), { force: true });
  }
  git("reset", "--soft", oid);
  git("update-ref", "refs/remotes/origin/" + options.branch, oid);
  process.stdout.write(oid + "\n");
}

async function publishWithTempBranch(seedHead, branchExists, produceOid, preservedNote) {
  const temp =
    "gh-signed-commit/" +
    seedHead.slice(0, 12) +
    "-" +
    Date.now().toString(36) +
    "-" +
    crypto.randomBytes(4).toString("hex");
  let created = false;
  let oid = null;
  try {
    await request("POST", "/repos/" + owner + "/" + repo + "/git/refs", {
      ref: "refs/heads/" + temp,
      sha: seedHead,
    });
    created = true;
    oid = await produceOid(temp);
    if (oid === null) return null;
    if (branchExists) {
      await request(
        "PATCH",
        "/repos/" + owner + "/" + repo + "/git/refs/" + refPath(options.branch),
        { sha: oid, force: false },
      );
    } else {
      await request("POST", "/repos/" + owner + "/" + repo + "/git/refs", {
        ref: "refs/heads/" + options.branch,
        sha: oid,
      });
    }
  } catch (error) {
    const now = await branchHead(options.branch).catch(() => null);
    if (oid === null || now !== oid) {
      const unchanged = branchExists ? now === seedHead : now === null;
      const state = unchanged
        ? options.branch + (branchExists ? " was not changed" : " was not created")
        : options.branch + " now points at " + (now || "an unknown commit");
      const suffix = preservedNote ? "; " + state + ", and " + preservedNote : "; " + state;
      throw new Error((error instanceof Error ? error.message : String(error)) + suffix);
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
  return oid;
}

async function resetTempBranch(temp, sha) {
  await request("PATCH", "/repos/" + owner + "/" + repo + "/git/refs/" + refPath(temp), {
    sha,
    force: true,
  });
}

function parseSignOffs(text) {
  const results = [];
  for (const raw of (text || "").split(/\r?\n/)) {
    if (!/^signed-off-by:/iu.test(raw)) continue;
    const match = /^Signed-off-by: (\S(?:.*\S)?) <([^<>\s]+)>[ \t]*$/iu.exec(raw);
    results.push(
      match
        ? { raw, valid: true, name: match[1], email: match[2] }
        : { raw, valid: false, name: "", email: "" },
    );
  }
  return results;
}

function sameAuthor(signOff, author) {
  return (
    signOff.valid &&
    signOff.name.trim().toLowerCase() === author.name.trim().toLowerCase() &&
    signOff.email.trim().toLowerCase() === author.email.trim().toLowerCase()
  );
}

function formatSignOff(author) {
  return "Signed-off-by: " + author.name.trim() + " <" + author.email.trim() + ">";
}

function isTrailerBlock(text) {
  const trimmed = (text || "").trim();
  if (!trimmed) return false;
  return trimmed.split(/\r?\n/).every((line) => /^[A-Za-z0-9][A-Za-z0-9-]*: \S/.test(line));
}

function withSignOff(body, author) {
  const trailer = formatSignOff(author);
  const trimmed = (body || "").trimEnd();
  if (!trimmed) return trailer;
  if (trimmed.split(/\r?\n/).some((line) => line.trim().toLowerCase() === trailer.toLowerCase()))
    return body;
  const paragraphs = trimmed.split(/\r?\n[ \t]*\r?\n/);
  return trimmed + (isTrailerBlock(paragraphs[paragraphs.length - 1]) ? "\n" : "\n\n") + trailer;
}

function requireAuthor(commit) {
  const name = typeof commit.author?.name === "string" ? commit.author.name.trim() : "";
  const email = typeof commit.author?.email === "string" ? commit.author.email.trim() : "";
  if (!name || !email) {
    throw new Error(
      "GitHub did not return commit author metadata for " +
        commit.oid +
        ", so Signed-off-by could not be verified",
    );
  }
  return { name, email };
}

function findSignOffMismatch(text, author) {
  const entries = parseSignOffs(text);
  if (entries.length === 0) return { raw: "", valid: false, name: "", email: "", missing: true };
  for (const entry of entries) {
    if (!sameAuthor(entry, author)) return entry;
  }
  return null;
}

function signOffMismatchError(bad, author) {
  if (bad.missing) {
    return (
      "commit message is missing a Signed-off-by trailer for GitHub commit author " +
      JSON.stringify(author.name + " <" + author.email + ">") +
      "; pass --signoff (-s) without a manual Signed-off-by, or use: " +
      formatSignOff(author)
    );
  }
  const found = bad.valid ? bad.name + " <" + bad.email + ">" : bad.raw.trim();
  return (
    "Signed-off-by " +
    JSON.stringify(found) +
    " does not match GitHub commit author " +
    JSON.stringify(author.name + " <" + author.email + ">") +
    "; pass --signoff (-s) without a manual Signed-off-by, or use: " +
    formatSignOff(author)
  );
}

async function prepareSignOff(headline, inRepo, preservedNote) {
  const callerSignOffs = parseSignOffs([headline, options.body].filter(Boolean).join("\n"));
  const malformed = callerSignOffs.find((entry) => !entry.valid);
  if (malformed) {
    throw new Error(
      "invalid Signed-off-by trailer " +
        JSON.stringify(malformed.raw.trim()) +
        '; use "Signed-off-by: Name <email>" or pass --signoff (-s) to add it from the GitHub commit author',
    );
  }
  if (!options.signoff && callerSignOffs.length === 0) return null;
  const viewer = await lookupViewer();
  if (viewer && viewer.name && callerSignOffs.length > 0) {
    const wrongName = callerSignOffs.find(
      (entry) => entry.name.toLowerCase() !== viewer.name.toLowerCase(),
    );
    if (wrongName) {
      const suffix = preservedNote
        ? "; " + options.branch + " was not changed, and " + preservedNote
        : "; " + options.branch + " was not changed";
      throw new Error(
        "Signed-off-by " +
          JSON.stringify(wrongName.name + " <" + wrongName.email + ">") +
          " does not match authenticated GitHub author " +
          JSON.stringify(viewer.name) +
          suffix +
          ". Pass --signoff (-s) without a manual Signed-off-by to add it automatically.",
      );
    }
  }
  const auto = options.signoff && callerSignOffs.length === 0;
  return { auto, candidate: auto ? guessSignOffAuthor(viewer, inRepo) : null };
}

async function lookupViewer() {
  try {
    const response = await fetch(api + "/user", { headers });
    if (response.ok) {
      const user = await response.json();
      const login = typeof user?.login === "string" ? user.login.trim() : "";
      const name = (typeof user?.name === "string" ? user.name.trim() : "") || login;
      const email = typeof user?.email === "string" ? user.email.trim() : "";
      if (name)
        return {
          login,
          name,
          email: email || null,
          id: typeof user?.id === "number" ? user.id : null,
        };
    }
    if (response.status === 403) {
      const gql = await fetch(api + "/graphql", {
        method: "POST",
        headers,
        body: JSON.stringify({ query: "query { viewer { login name databaseId } }" }),
      });
      if (gql.ok) {
        const payload = await gql.json();
        const viewer = payload?.data?.viewer;
        const login = typeof viewer?.login === "string" ? viewer.login.trim() : "";
        const name = (typeof viewer?.name === "string" ? viewer.name.trim() : "") || login;
        if (name)
          return {
            login,
            name,
            email: null,
            id: typeof viewer?.databaseId === "number" ? viewer.databaseId : null,
          };
      }
    }
  } catch {}
  return null;
}

function guessSignOffAuthor(viewer, inRepo) {
  if (inRepo && viewer?.name) {
    try {
      const log = execFileSync("git", ["log", "-n", "5", "--format=%an%x00%ae%x00%ce", "HEAD"], {
        stdio: ["ignore", "pipe", "ignore"],
      }).toString();
      for (const line of log.split(/\r?\n/)) {
        if (!line) continue;
        const [name, email, committerEmail] = line.split("\0");
        if (
          committerEmail === "noreply@github.com" &&
          name.trim().toLowerCase() === viewer.name.toLowerCase() &&
          email.trim()
        ) {
          return { name: name.trim(), email: email.trim() };
        }
      }
    } catch {}
  }
  if (viewer?.name && viewer.email) return { name: viewer.name, email: viewer.email };
  if (viewer?.name && viewer.id && viewer.login) {
    return {
      name: viewer.name,
      email: viewer.id + "+" + viewer.login + "@users.noreply.github.com",
    };
  }
  return { name: viewer?.name || "pending", email: "pending@invalid" };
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

async function mergeBranchOnGitHub(base, head, commitMessage, localMerge) {
  const body = { base, head };
  if (commitMessage) body.commit_message = commitMessage;
  const response = await fetch(api + "/repos/" + owner + "/" + repo + "/merges", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (localMerge && !response.ok) {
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
  return { oid: payload.sha, author: payload.commit?.author ?? null };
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
