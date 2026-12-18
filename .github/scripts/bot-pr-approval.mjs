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

  // A rerun must still be backed by the triggering review, not a dismissed
  // approval or one superseded by a later request for changes.
  const reviews = await github.paginate(github.rest.pulls.listReviews, {
    ...target,
    per_page: 100,
  });
  const latest = reviews.findLast(
    (item) =>
      item.user?.id === review.user.id &&
      ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(item.state),
  );
  if (latest?.id !== review.id || latest.state !== "APPROVED" || latest.commit_id !== pr.head.sha)
    return false;
  const { data: access } = await github.rest.repos.getCollaboratorPermissionLevel({
    ...context.repo,
    username: review.user.login,
  });
  return (
    access.user?.id === review.user.id && ["write", "maintain", "admin"].includes(access.permission)
  );
}
