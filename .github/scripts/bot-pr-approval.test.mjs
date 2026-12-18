import assert from "node:assert/strict";
import { test } from "node:test";
import { approvedReview } from "./bot-pr-approval.mjs";

const review = {
  id: 8,
  state: "APPROVED",
  commit_id: "head",
  user: { type: "User", login: "ada", id: 42 },
};
const pr = {
  number: 7,
  base: { ref: "main" },
  head: { sha: "head", repo: { full_name: "vercel/eve" } },
  state: "open",
  user: { id: 99, login: "roboeve[bot]" },
};
const run = { pull_requests: [{ number: 7 }] };

function fixture({
  reviews = [review],
  original = pr,
  current = original,
  submitted = review,
  permission = "write",
  id = 42,
  runs = [run],
} = {}) {
  const context = {
    eventName: "pull_request_review",
    repo: { owner: "vercel", repo: "eve" },
    payload: { pull_request: original, review: submitted, repository: { default_branch: "main" } },
  };
  const github = {
    rest: {
      pulls: { get: async () => ({ data: current }) },
      repos: {
        getCollaboratorPermissionLevel: async () => ({ data: { permission, user: { id } } }),
      },
      actions: {
        listWorkflowRuns: async ({ workflow_id, head_sha, event }) => {
          assert.equal(workflow_id, "bundle-analysis.yml");
          assert.equal(head_sha, "head");
          assert.equal(event, "pull_request");
          return { data: { workflow_runs: runs } };
        },
      },
    },
    paginate: async () => reviews,
  };
  return { github, context, workflow: "bundle-analysis.yml" };
}

test("only a current human maintainer approval for the triggering head authorizes CI", async () => {
  for (const permission of ["write", "maintain", "admin"]) {
    assert.equal(await approvedReview(fixture({ permission })), true);
  }
  for (const options of [
    { permission: "triage" },
    { id: 43 },
    { reviews: [] },
    { submitted: { ...review, state: "commented" } },
    { submitted: { ...review, commit_id: "old" } },
    { submitted: { ...review, user: { ...review.user, type: "Bot" } } },
    { current: { ...pr, head: { sha: "new" } } },
    { current: { ...pr, state: "closed" } },
    { current: { ...pr, base: { ref: "other" } } },
    { original: { ...pr, base: { ref: "other" } }, current: pr },
    { original: { ...pr, head: { ...pr.head, repo: { full_name: "other/eve" } } } },
    { reviews: [{ ...review, commit_id: "old" }] },
    { reviews: [{ ...review, id: 9 }] },
    { reviews: [review, { ...review, state: "DISMISSED" }] },
    { reviews: [review, { ...review, state: "CHANGES_REQUESTED" }] },
  ])
    assert.equal(await approvedReview(fixture(options)), false);
});

test("only the first eligible approval runs CI when maintainers approve the same head", async () => {
  const second = { ...review, id: 9, user: { type: "User", login: "ben", id: 43 } };
  const repeated = { ...review, id: 10 };
  const reviews = [review, second, repeated];
  const results = await Promise.all(
    reviews.map((submitted) => {
      const deps = fixture({ submitted, reviews });
      deps.github.rest.repos.getCollaboratorPermissionLevel = async ({ username }) => ({
        data: { permission: "write", user: { id: username === "ada" ? 42 : 43 } },
      });
      return approvedReview(deps);
    }),
  );
  assert.deepEqual(results, [true, false, false]);
});

test("an earlier approval without write permission does not claim the run", async () => {
  const outsider = { ...review, id: 6, user: { type: "User", login: "guest", id: 1 } };
  const deps = fixture({ reviews: [outsider, review] });
  deps.github.rest.repos.getCollaboratorPermissionLevel = async ({ username }) => ({
    data:
      username === "guest"
        ? { permission: "read", user: { id: 1 } }
        : { permission: "write", user: { id: 42 } },
  });
  assert.equal(await approvedReview(deps), true);
});

test("a review does not start workflows excluded by the PR path filter or selected for a different PR", async () => {
  for (const runs of [
    [],
    [{ pull_requests: [{ number: 9 }] }],
    [{ ...run, display_title: "PR #7 [labeled] example" }],
  ]) {
    assert.equal(await approvedReview(fixture({ runs })), false);
  }
});

test("human PRs do not run twice, but a bot push to a human PR waits for review", async () => {
  const original = { ...pr, user: { login: "human", id: 5 } };
  assert.equal(await approvedReview(fixture({ original })), false);
  for (const key of ["actor", "triggering_actor"]) {
    assert.equal(
      await approvedReview(fixture({ original, runs: [{ ...run, [key]: pr.user }] })),
      true,
    );
  }
});
