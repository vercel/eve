const BOT = "roboeve[bot]";

export async function approvedReview({ github, context, workflow }) {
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
  const original = data.workflow_runs.find(
    (run) =>
      !/^PR #\d+ \[labeled\]/u.test(run.display_title) &&
      run.pull_requests.some((pull) => pull.number === pr.number),
  );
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
      return item.id === review.id && item.user.id === review.user.id;
    }
  }
  return false;
}
