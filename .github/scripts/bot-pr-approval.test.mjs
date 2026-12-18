import assert from "node:assert/strict";
import { test } from "node:test";
import { approved, retryBlocked } from "./bot-pr-approval.mjs";

const review = {
  state: "APPROVED",
  commit_id: "head",
  user: { type: "User", login: "ada", id: 42 },
};
const pr = {
  number: 7,
  base: { ref: "main" },
  head: { sha: "head" },
  state: "open",
  user: { id: 99, login: "roboeve[bot]" },
};
const blocked = { name: "approve bot PR / Check reviewed revision", conclusion: "failure" };
const run = {
  id: 123,
  workflow_id: 1,
  run_attempt: 1,
  pull_requests: [pr],
  status: "completed",
  conclusion: "failure",
};

function fixture({
  reviews = [review],
  current = pr,
  permission = "write",
  id = 42,
  runs = [run],
} = {}) {
  const retried = [];
  const context = {
    repo: { owner: "vercel", repo: "eve" },
    payload: { pull_request: pr, review, repository: { default_branch: "main" } },
  };
  const github = {
    rest: {
      pulls: { get: async () => ({ data: current }) },
      repos: {
        getCollaboratorPermissionLevel: async () => ({ data: { permission, user: { id } } }),
      },
      actions: {
        listWorkflowRunsForRepo: async ({ head_sha, event }) => {
          assert.equal(head_sha, "head");
          assert.equal(event, "pull_request");
          return { data: { workflow_runs: runs } };
        },
        listJobsForWorkflowRun: async ({ run_id }) => ({
          data: { jobs: run_id === 456 ? [{ ...blocked, name: "failed test" }] : [blocked] },
        }),
        getWorkflowRun: async () => ({ data: run }),
      },
    },
    paginate: async () => reviews,
    request: async (route, { run_id }) => {
      assert.equal(route, "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs");
      retried.push(run_id);
    },
  };
  return { github, context, retried };
}

test("only a current human maintainer approval for the triggering head authorizes CI", async () => {
  for (const permission of ["write", "maintain", "admin"]) {
    assert.equal(await approved(fixture({ permission })), true);
  }
  for (const options of [
    { permission: "triage" },
    { id: 43 },
    { reviews: [] },
    { current: { ...pr, head: { sha: "new" } } },
    { current: { ...pr, state: "closed" } },
    { current: { ...pr, base: { ref: "other" } } },
    { reviews: [{ ...review, commit_id: "old" }] },
    { reviews: [{ ...review, user: { ...review.user, type: "Bot" } }] },
    { reviews: [review, { ...review, state: "DISMISSED" }] },
    { reviews: [review, { ...review, state: "CHANGES_REQUESTED" }] },
  ])
    assert.equal(await approved(fixture(options)), false);
});

test("one approval retries blocked runs, not failed tests, superseded attempts or other PRs", async (t) => {
  t.mock.method(globalThis, "setTimeout", (callback) => callback());
  const deps = fixture({
    runs: [
      run,
      { ...run, id: 122 },
      { ...run, workflow_id: 2, id: 456 },
      { ...run, workflow_id: 3, id: 789, status: "in_progress", conclusion: null },
      { ...run, workflow_id: 4, id: 888, pull_requests: [{ number: 8 }] },
    ],
  });
  await retryBlocked(deps);
  assert.deepEqual(deps.retried, [123, 789]);
});

test("retargeting a non-default base to main cannot authorize the original run", async () => {
  const deps = fixture();
  deps.context.payload.pull_request = { ...pr, base: { ref: "other" } };
  assert.equal(await approved(deps), false);
});

test("an early review retries a gate that reports failure after the review", async (t) => {
  t.mock.method(globalThis, "setTimeout", (callback) => callback());
  const deps = fixture({ runs: [{ ...run, status: "in_progress", conclusion: null }] });
  let reads = 0;
  deps.github.rest.actions.listJobsForWorkflowRun = async () => ({
    data: { jobs: reads++ ? [blocked] : [] },
  });
  await retryBlocked(deps);
  assert.deepEqual(deps.retried, [123]);
});

test("a skipped duplicate does not hide the canonical approval failure", async () => {
  const deps = fixture({ runs: [{ ...run, id: 124 }, run] });
  deps.github.rest.actions.listJobsForWorkflowRun = async ({ run_id }) => ({
    data: {
      jobs: run_id === 124 ? [{ name: "approve bot PR", conclusion: "skipped" }] : [blocked],
    },
  });
  await retryBlocked(deps);
  assert.deepEqual(deps.retried, [123]);
});

test("a newer approved run with a failing test prevents a stale retry", async () => {
  const deps = fixture({ runs: [{ ...run, id: 124 }, run] });
  deps.github.rest.actions.listJobsForWorkflowRun = async ({ run_id }) => ({
    data: { jobs: run_id === 124 ? [{ ...blocked, conclusion: "success" }] : [blocked] },
  });
  await retryBlocked(deps);
  assert.deepEqual(deps.retried, []);
});

test("approval survives an independent job running for ten more minutes", async (t) => {
  let elapsed = 0;
  t.mock.method(globalThis, "setTimeout", (callback, ms) => {
    elapsed += ms;
    callback();
  });
  const active = { ...run, status: "in_progress", conclusion: null };
  const deps = fixture({ runs: [active] });
  deps.github.rest.actions.getWorkflowRun = async () => ({
    data: elapsed < 600_000 ? active : run,
  });
  await retryBlocked(deps);
  assert.deepEqual(deps.retried, [123]);
});

test("a concurrent retry does not prevent another workflow from restarting", async () => {
  const deps = fixture({ runs: [run, { ...run, id: 789, workflow_id: 2 }] });
  const request = deps.github.request;
  deps.github.request = async (route, target) => {
    if (target.run_id === 123) throw Object.assign(new Error("conflict"), { status: 409 });
    await request(route, target);
  };
  deps.github.rest.actions.getWorkflowRun = async () => ({ data: { ...run, run_attempt: 2 } });
  await retryBlocked(deps);
  assert.deepEqual(deps.retried, [789]);
});

test("a permission failure is reported after the other retries", async () => {
  const deps = fixture({ runs: [run, { ...run, id: 789, workflow_id: 2 }] });
  const request = deps.github.request;
  deps.github.request = async (route, target) => {
    if (target.run_id === 123) throw Object.assign(new Error("forbidden"), { status: 403 });
    await request(route, target);
  };
  await assert.rejects(retryBlocked(deps), AggregateError);
  assert.deepEqual(deps.retried, [789]);
});

test("an unprivileged review cannot trigger retries", async () => {
  const deps = fixture({ permission: "read" });
  await retryBlocked(deps);
  assert.deepEqual(deps.retried, []);
});
