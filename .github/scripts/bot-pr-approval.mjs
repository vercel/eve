// A review starts retries, but never grants access by itself. Each PR run checks
// GitHub again, including manual reruns, against its own immutable event SHA.
export async function approved({ github, context }) {
  const { pull_request: pr } = context.payload;
  const target = { ...context.repo, pull_number: pr.number };
  const { data: current } = await github.rest.pulls.get(target);
  if (current.state !== "open" || current.head.sha !== pr.head.sha) return false;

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
  // Allow a gate that read reviews just before this event to report its result.
  await wait();
  const actions = github.rest.actions;
  const { data } = await actions.listWorkflowRunsForRepo({
    ...context.repo,
    event: "pull_request",
    head_sha: pr.head.sha,
    per_page: 100,
  });
  const seen = new Set();
  for (const run of data.workflow_runs) {
    if (!run.pull_requests.some((p) => p.number === pr.number)) continue;
    if (seen.has(run.workflow_id) || /^PR #\d+ \[labeled\]/u.test(run.display_title)) continue;
    seen.add(run.workflow_id);
    if (run.conclusion && run.conclusion !== "failure") continue;
    const target = { ...context.repo, run_id: run.id };
    const {
      data: { jobs },
    } = await actions.listJobsForWorkflowRun({ ...target, per_page: 100 });
    const gate = jobs.find((job) => job.name === "approve bot PR / Check reviewed revision");
    if (gate?.conclusion !== "failure") continue;
    // The aggregate check can still be finishing when the review arrives.
    let status = run;
    for (let i = 0; i < 12 && status.status !== "completed"; i++) {
      await wait();
      status = (await actions.getWorkflowRun(target)).data;
    }
    if (status.conclusion === "failure") {
      await github.request(
        "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs",
        target,
      );
    }
  }
}
