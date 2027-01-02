const BOT = "roboeve[bot]";

export async function approvedReview({ github, context, workflow, carryApproval = false }) {
  const { pull_request: pr, review, repository } = context.payload;
  if (
    context.eventName !== "pull_request_review" ||
    review.state?.toUpperCase() !== "APPROVED" ||
    review.user?.type !== "User" ||
    review.user.id === pr.user.id ||
    review.commit_id !== pr.head.sha ||
    pr.head.repo?.full_name !== `${context.repo.owner}/${context.repo.repo}` ||
    !repository.default_branch ||
    pr.base.ref !== repository.default_branch
  )
    return false;

  // Review events have no paths filter. Match GitHub's original path-filtered
  // PR run, including bot pushes to PRs opened by a human.
  const { data } = await github.rest.actions.listWorkflowRuns({
    ...context.repo,
    workflow_id: workflow,
    event: "pull_request",
    head_sha: pr.head.sha,
    per_page: 100,
  });
  const runs = data.workflow_runs.filter(
    (run) =>
      !/^PR #\d+ \[labeled\]/u.test(run.display_title) &&
      run.pull_requests.some((pull) => pull.number === pr.number),
  );
  const [original] = runs;
  if (
    !original ||
    ![pr.user, original.actor, original.triggering_actor].some((user) => user?.login === BOT)
  )
    return false;

  const target = { ...context.repo, pull_number: pr.number };
  const { data: current } = await github.rest.pulls.get(target);
  if (
    current.base.ref !== repository.default_branch ||
    current.state !== "open" ||
    current.head.sha !== pr.head.sha
  )
    return false;

  // GitHub lists reviews chronologically. Pick the same first valid approval
  // across concurrent events, even if a reviewer approves the same head twice.
  const reviews = await github.paginate(github.rest.pulls.listReviews, {
    ...target,
    per_page: 100,
  });
  const approvals = new Map();
  for (const item of reviews) {
    const user = item.user;
    if (user?.type !== "User" || user.id === pr.user.id) continue;
    if (item.state === "CHANGES_REQUESTED" || item.state === "DISMISSED") {
      approvals.delete(user.id);
    } else if (
      item.state === "APPROVED" &&
      item.commit_id === pr.head.sha &&
      !approvals.has(user.id)
    ) {
      approvals.set(user.id, item);
    }
  }
  for (const item of approvals.values()) {
    const { data: access } = await github.rest.repos.getCollaboratorPermissionLevel({
      ...context.repo,
      username: item.user.login,
    });
    if (
      access.user?.id === item.user.id &&
      ["write", "maintain", "admin"].includes(access.permission)
    ) {
      if (item.id !== review.id || item.user.id !== review.user.id) return false;
      return !(
        carryApproval &&
        isBot(pr.user) &&
        (await suiteAlreadyRan({ github, context, workflow, runs }))
      );
    }
  }
  return false;
}

const BOT_ID = 311457182;
const WEB_FLOW_ID = 19864447;
const FACTORY_BRANCH = /^(?:autofix\/issue-\d+-[a-z0-9-]+|factory\/change-[0-9a-f]{24})$/u;
const SHA = /^[0-9a-f]{40}$/u;
const TRAILER_KEY = /^shepherd-approval\s*:/iu;
const TRAILER = /^Shepherd-Approval: ([1-9]\d*)$/u;
const DECISIVE_REVIEWS = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
const MAX_FOLLOW_UP_COMMITS = 20;
const MAX_REVIEWERS = 50;
const MAX_PAGES = 10;
const MAX_DEDUPE_RUNS = 5;
// GitHub returns at most 300 files for a commit before paginating.
const COMMIT_FILE_LIMIT = 300;

/**
 * Whether a maintainer's standing approval of an eve factory PR covers the
 * head of this `pull_request` event. Any error denies.
 */
export async function carriedApproval({ github, context }) {
  try {
    const denial = await carryDenial({ github, context });
    if (denial) console.log(`Approval not carried forward: ${denial}.`);
    return denial === null;
  } catch (error) {
    console.warn(`Approval not carried forward: ${error?.message ?? error}`);
    return false;
  }
}

function isBot(user) {
  return user?.id === BOT_ID && user.login === BOT;
}

function isEligiblePull(pull, { repo, defaultBranch, head, branch }) {
  return (
    isBot(pull.user) &&
    pull.state === "open" &&
    pull.head.repo?.full_name === repo &&
    pull.base.repo?.full_name === repo &&
    pull.base.ref === defaultBranch &&
    pull.head.sha === head &&
    pull.head.ref === branch
  );
}

async function listAll(endpoint, params) {
  const items = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const { data } = await endpoint({ ...params, per_page: 100, page });
    if (!Array.isArray(data)) throw new Error("unexpected list response");
    items.push(...data);
    if (data.length < 100) return items;
  }
  throw new Error(`list exceeds ${MAX_PAGES} pages`);
}

function touchesCiConfig(files) {
  return files.some((file) => {
    if (typeof file.filename !== "string" || !file.filename) {
      throw new Error("changed file has no name");
    }
    return [file.filename, file.previous_filename].some((name) => {
      if (name === undefined || name === null) return false;
      const path = name.toLowerCase();
      return path === ".github" || path.startsWith(".github/");
    });
  });
}

async function standingApprovals(github, repo, reviews) {
  const decisive = reviews
    .filter(
      (item) =>
        item.user?.type === "User" &&
        Number.isSafeInteger(item.user.id) &&
        item.user.id !== BOT_ID &&
        DECISIVE_REVIEWS.has(item.state),
    )
    .map((item) => {
      const at = Date.parse(item.submitted_at);
      if (Number.isNaN(at)) throw new Error(`review ${item.id} has no submission time`);
      return { item, at };
    })
    // A review started as pending can be listed before reviews submitted earlier.
    .sort((a, b) => a.at - b.at);

  const latest = new Map();
  for (const { item } of decisive) latest.set(item.user.id, item);
  const active = [...latest.values()].filter((item) => item.state !== "DISMISSED");
  if (!active.some((item) => item.state === "APPROVED")) return [];
  if (active.length > MAX_REVIEWERS) throw new Error("too many reviewers");

  const approvals = [];
  for (const item of active) {
    const { data: access } = await github.rest.repos.getCollaboratorPermissionLevel({
      ...repo,
      username: item.user.login,
    });
    if (
      access.user?.id !== item.user.id ||
      !["write", "maintain", "admin"].includes(access.permission)
    )
      continue;
    if (item.state === "CHANGES_REQUESTED") return [];
    if (!Number.isSafeInteger(item.id) || !SHA.test(item.commit_id ?? "")) {
      throw new Error("approval has no valid id or commit");
    }
    approvals.push(item);
  }
  return approvals;
}

function namedApproval(message) {
  const lines = String(message ?? "")
    .split(/\r?\n/u)
    .filter((line) => TRAILER_KEY.test(line));
  return lines.length === 1 ? (TRAILER.exec(lines[0])?.[1] ?? null) : null;
}

async function carryDenial({ github, context }) {
  const { action, pull_request: pr, repository } = context.payload;
  if (context.eventName !== "pull_request" || !["synchronize", "reopened"].includes(action)) {
    return "unsupported event";
  }
  const scope = {
    repo: `${context.repo.owner}/${context.repo.repo}`,
    defaultBranch: repository?.default_branch,
    head: pr.head.sha,
    branch: pr.head.ref,
  };
  if (
    !scope.defaultBranch ||
    !SHA.test(scope.head ?? "") ||
    !FACTORY_BRANCH.test(scope.branch ?? "") ||
    !isEligiblePull(pr, scope)
  )
    return "not an eve factory PR on the default branch";

  const target = { ...context.repo, pull_number: pr.number };
  const { data: current } = await github.rest.pulls.get(target);
  if (!isEligiblePull(current, scope)) return "PR changed since this event";

  const reviews = await listAll(github.rest.pulls.listReviews, target);
  const approvals = await standingApprovals(github, context.repo, reviews);
  if (approvals.length === 0) return "no unopposed maintainer approval";
  const approvalIds = new Set(approvals.map((item) => String(item.id)));
  const approvedCommits = new Set(approvals.map((item) => item.commit_id));

  // The walk may stop at the head itself: GitHub moves an approval's commit_id
  // onto a later clean merge from the default branch.
  let sha = scope.head;
  for (let walked = 0; !approvedCommits.has(sha); walked += 1) {
    if (walked === MAX_FOLLOW_UP_COMMITS) {
      return `no approved commit within ${MAX_FOLLOW_UP_COMMITS} first-parent commits`;
    }
    const { data: commit, headers } = await github.rest.repos.getCommit({
      ...context.repo,
      ref: sha,
    });
    if (commit.sha !== sha) throw new Error(`unexpected commit for ${sha}`);
    if (
      !isBot(commit.author) ||
      commit.committer?.login !== "web-flow" ||
      commit.committer.id !== WEB_FLOW_ID ||
      commit.commit?.verification?.verified !== true
    )
      return `${sha} is not a verified commit from ${BOT}`;
    if (!approvalIds.has(namedApproval(commit.commit.message))) {
      return `${sha} does not name a standing approval`;
    }

    const parents = commit.parents.map((parent) => parent.sha);
    if (!parents.every((parent) => SHA.test(parent ?? ""))) {
      throw new Error(`${sha} has an invalid parent`);
    }
    if (parents.length === 1) {
      if (
        !Array.isArray(commit.files) ||
        commit.files.length >= COMMIT_FILE_LIMIT ||
        /rel="next"/u.test(headers?.link ?? "")
      )
        return `${sha} has an incomplete file list`;
      if (touchesCiConfig(commit.files)) return `${sha} changes .github/`;
    } else if (parents.length === 2) {
      const { data: comparison } = await github.rest.repos.compareCommitsWithBasehead({
        ...context.repo,
        basehead: `${scope.defaultBranch}...${parents[1]}`,
        per_page: 1,
      });
      if (!["behind", "identical"].includes(comparison.status)) {
        return `${sha} merges a commit outside ${scope.defaultBranch}`;
      }
    } else {
      return `${sha} has ${parents.length} parents`;
    }
    sha = parents[0];
  }

  const files = await listAll(github.rest.pulls.listFiles, target);
  if (files.length !== current.changed_files) return "PR file list is incomplete";
  if (touchesCiConfig(files)) return "PR changes .github/";

  // The file list follows the live head, so confirm it still matches.
  const { data: latest } = await github.rest.pulls.get(target);
  return isEligiblePull(latest, scope) ? null : "PR changed since this event";
}

/**
 * Whether a `pull_request` run for this head passed the suite or is running it.
 * A deferred run also concludes `success`, so only its jobs tell them apart.
 * Both e2e workflows name their first job `changes` and their required check
 * after the workflow file. Any error lets the review start the suite.
 */
async function suiteAlreadyRan({ github, context, workflow, runs }) {
  const required = workflow.replace(/\.ya?ml$/u, "");
  try {
    for (const run of runs.slice(0, MAX_DEDUPE_RUNS)) {
      const { data } = await github.rest.actions.listJobsForWorkflowRun({
        ...context.repo,
        run_id: run.id,
        filter: "latest",
        per_page: 100,
      });
      const result = data.jobs.find((job) => job.name === required);
      const changes = data.jobs.find((job) => job.name === "changes");
      const passed = result?.conclusion === "success";
      const running =
        run.status !== "completed" &&
        result?.status !== "completed" &&
        changes !== undefined &&
        (changes.status !== "completed" || changes.conclusion === "success");
      if (passed || running) {
        console.log(`Run ${run.id} already covers ${required} for this revision.`);
        return true;
      }
    }
  } catch (error) {
    console.warn(`Could not check earlier runs: ${error?.message ?? error}`);
  }
  return false;
}
