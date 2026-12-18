// A review starts retries, but never grants access by itself. Each PR run checks
// GitHub again, including manual reruns, against its own immutable event SHA.
export async function approved({ github, context }) {
  const { pull_request: pr, repository } = context.payload;
  if (!repository?.default_branch || pr.base.ref !== repository.default_branch) return false;
  const target = { ...context.repo, pull_number: pr.number };
  const { data: current } = await github.rest.pulls.get(target);
  if (
    current.base.ref !== repository.default_branch ||
    current.state !== "open" ||
    current.head.sha !== pr.head.sha
  )
    return false;

  const reviews = await github.paginate(github.rest.pulls.listReviews, {
    ...target,
    per_page: 100,
  });
  const latest = new Map();
  for (const review of reviews) {
    if (review.user?.type !== "User" || review.user.id === current.user.id) continue;
    if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) {
      latest.set(review.user.id, review);
    }
  }
  for (const { user, state, commit_id } of latest.values()) {
    if (state !== "APPROVED" || commit_id !== pr.head.sha) continue;
    const { data } = await github.rest.repos.getCollaboratorPermissionLevel({
      ...context.repo,
      username: user.login,
    });
    if (data.user?.id === user.id && ["write", "maintain", "admin"].includes(data.permission)) {
      return true;
    }
  }
  return false;
}

// Retry the original pull_request runs so path filters, merge refs and required
// check names stay the same. Never retry a failed test on another approval.
export async function retryBlocked(
  { github, context },
  wait = () => new Promise((resolve) => setTimeout(resolve, 5000)),
) {
  const { pull_request: pr, review } = context.payload;
  if (review.commit_id !== pr.head.sha || !(await approved({ github, context }))) return;

  const actions = github.rest.actions;
  const { data } = await actions.listWorkflowRunsForRepo({
    ...context.repo,
    event: "pull_request",
    head_sha: pr.head.sha,
    per_page: 100,
  });
  const retries = new Map();
  for (const run of data.workflow_runs) {
    if (!run.pull_requests.some((p) => p.number === pr.number)) continue;
    if (retries.has(run.workflow_id) || /^PR #\d+ \[labeled\]/u.test(run.display_title)) continue;
    if (![pr.user, run.actor, run.triggering_actor].some((user) => user?.login === "roboeve[bot]"))
      continue;
    retries.set(run.workflow_id, retryRun(github, context.repo, run, wait));
  }
  const results = await Promise.allSettled(retries.values());
  const errors = results
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  if (errors.length) throw new AggregateError(errors, "Could not retry all blocked checks");
}

async function retryRun(github, repo, run, wait) {
  const actions = github.rest.actions;
  const target = { ...repo, run_id: run.id };
  // A review can arrive before the approval job appears, or while the required
  // aggregate is still finishing. Only completed runs can be retried.
  for (let attempt = 0; attempt <= 12; attempt++) {
    if (run.conclusion && run.conclusion !== "failure") return;
    const {
      data: { jobs },
    } = await actions.listJobsForWorkflowRun({ ...target, per_page: 100 });
    const gate = jobs.find((job) => job.name === "approve bot PR / Check reviewed revision");
    if (gate?.conclusion && gate.conclusion !== "failure") return;
    if (run.status === "completed") {
      if (run.conclusion !== "failure" || gate?.conclusion !== "failure") return;
      try {
        await github.request(
          "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs",
          target,
        );
      } catch (error) {
        if (![403, 409].includes(error.status)) throw error;
        const { data } = await actions.getWorkflowRun(target);
        if (!(data.run_attempt > run.run_attempt)) throw error;
      }
      return;
    }
    if (attempt === 12) {
      if (gate) throw new Error(`Timed out waiting for approval check on run ${run.id}`);
      return;
    }
    await wait();
    run = (await actions.getWorkflowRun(target)).data;
  }
}
