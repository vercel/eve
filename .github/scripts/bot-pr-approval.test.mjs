import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { approvedReview, carriedApproval } from "./bot-pr-approval.mjs";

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

const bot = { id: 311457182, login: "roboeve[bot]", type: "Bot" };
const ada = review.user;
const ben = { type: "User", login: "ben", id: 43 };
const guest = { type: "User", login: "guest", id: 1 };
const sha = (n) => n.toString(16).padStart(40, "0");
const MAIN = sha(1000);

function approval(id, user, commit, extra = {}) {
  return {
    id,
    user,
    state: "APPROVED",
    commit_id: sha(commit),
    submitted_at: new Date(Date.UTC(2027, 0, 1, 0, id)).toISOString(),
    ...extra,
  };
}

function followUp(n, { approvalId = 8, parents = [sha(n - 1)], ...extra } = {}) {
  return {
    sha: sha(n),
    author: bot,
    committer: { id: 19864447, login: "web-flow" },
    parents: parents.map((parent) => ({ sha: parent })),
    files: [{ filename: "packages/eve/src/index.ts" }],
    commit: {
      message: `fix: follow up\n\nShepherd-Approval: ${approvalId}\nSigned-off-by: bot <b@x>`,
      verification: { verified: true },
    },
    ...extra,
  };
}

function carryFixture({
  commits = [followUp(2), followUp(3)],
  reviews = [approval(8, ada, 1)],
  files = [{ filename: "packages/eve/src/index.ts" }],
  action = "synchronize",
  branch = "autofix/issue-12-fix-it",
  event = (pull) => pull,
  live = (pull) => pull,
  comparison = "behind",
  link,
  fail,
} = {}) {
  const pull = {
    number: 7,
    state: "open",
    user: bot,
    base: { ref: "main", repo: { full_name: "vercel/eve" } },
    head: { sha: commits.at(-1).sha, ref: branch, repo: { full_name: "vercel/eve" } },
    changed_files: files.length,
  };
  const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
  const api = (name, respond) => async (params) => {
    if (fail === name) throw new Error("HTTP 502");
    return respond(params);
  };
  const list = (name, items) =>
    api(name, ({ page, per_page }) => ({
      data: items.slice((page - 1) * per_page, page * per_page),
    }));
  let reads = 0;
  const github = {
    rest: {
      pulls: {
        get: api("get", () => ({ data: live(structuredClone(pull), (reads += 1)) })),
        listReviews: list("listReviews", reviews),
        listFiles: list("listFiles", files),
      },
      repos: {
        getCollaboratorPermissionLevel: api("permission", ({ username }) => ({
          data: {
            permission: username === "guest" ? "read" : "write",
            user: { id: [ada, ben, guest].find((user) => user.login === username).id },
          },
        })),
        getCommit: api("getCommit", ({ ref }) => ({
          data: bySha.get(ref) ?? followUp(Number.parseInt(ref, 16), { author: ben }),
          headers: link ? { link } : {},
        })),
        compareCommitsWithBasehead: api("compare", ({ basehead }) => ({
          data: { status: basehead === `main...${MAIN}` ? comparison : "diverged" },
        })),
      },
    },
  };
  const context = {
    eventName: "pull_request",
    repo: { owner: "vercel", repo: "eve" },
    payload: {
      action,
      pull_request: event(structuredClone(pull)),
      repository: { default_branch: "main" },
    },
  };
  return { github, context };
}

async function expectDenied(cases) {
  for (const [name, options] of Object.entries(cases)) {
    assert.equal(await carriedApproval(carryFixture(options)), false, name);
  }
}

const edit = (change) => (pull) => {
  change(pull);
  return pull;
};

test("a standing maintainer approval carries to later factory commits", async (t) => {
  t.mock.method(console, "log", () => {});
  const merge = followUp(3, { parents: [sha(2), MAIN], files: [{ filename: ".github/x" }] });
  for (const options of [
    {},
    { action: "reopened" },
    { branch: `factory/change-${"0a".repeat(12)}` },
    { commits: [followUp(2), merge] },
    { commits: [followUp(2), merge], comparison: "identical" },
    { commits: Array.from({ length: 20 }, (_, i) => followUp(i + 2)) },
    // GitHub re-anchors approvals onto a clean merge from the default branch.
    { reviews: [approval(8, ada, 3)] },
    // A second maintainer's approval keeps earlier trailers valid.
    {
      reviews: [approval(8, ada, 1), approval(9, ben, 1)],
      commits: [followUp(2), followUp(3, { approvalId: 9 })],
    },
    { reviews: [approval(8, ada, 50), approval(9, ben, 1)] },
    {
      reviews: [
        approval(7, ben, 1, { state: "CHANGES_REQUESTED" }),
        approval(8, ada, 1),
        approval(9, ben, 1, { state: "DISMISSED" }),
        approval(10, ada, 3, { state: "COMMENTED" }),
        approval(11, guest, 3, { state: "CHANGES_REQUESTED" }),
      ],
    },
  ])
    assert.equal(await carriedApproval(carryFixture(options)), true);
});

test("only the live head of an open factory PR on the default branch is eligible", async (t) => {
  t.mock.method(console, "log", () => {});
  const other = carryFixture();
  other.context.eventName = "pull_request_target";
  assert.equal(await carriedApproval(other), false);
  await expectDenied({
    opened: { action: "opened" },
    branch: { branch: "feature/x" },
    suffix: { branch: `factory/change-${"0".repeat(25)}` },
    impostor: { event: edit((pull) => (pull.user.id = 99)), live: edit((p) => (p.user.id = 99)) },
    fork: { event: edit((pull) => (pull.head.repo.full_name = "other/eve")) },
    base: { event: edit((pull) => (pull.base.ref = "next")) },
    closed: { live: edit((pull) => (pull.state = "closed")) },
    moved: { live: edit((pull) => (pull.head.sha = sha(4))) },
    retargeted: { live: edit((pull) => (pull.base.ref = "next")) },
    raced: { live: (pull, reads) => (reads > 1 ? edit((p) => (p.head.sha = sha(4)))(pull) : pull) },
  });
});

test("carry-forward needs an unopposed, current maintainer approval", async (t) => {
  t.mock.method(console, "log", () => {});
  const mismatch = carryFixture();
  mismatch.github.rest.repos.getCollaboratorPermissionLevel = async () => ({
    data: { permission: "admin", user: { id: 500 } },
  });
  assert.equal(await carriedApproval(mismatch), false);
  const blocked = approval(9, ben, 2, { state: "CHANGES_REQUESTED" });
  await expectDenied({
    none: { reviews: [] },
    guest: { reviews: [approval(8, guest, 1)] },
    bot: { reviews: [approval(8, { ...ada, type: "Bot" }, 1)] },
    dismissed: { reviews: [approval(8, ada, 1, { state: "DISMISSED" })] },
    opposed: { reviews: [approval(8, ada, 1), blocked] },
    outOfOrder: { reviews: [blocked, approval(8, ada, 1), approval(7, ben, 1)] },
    superseded: { reviews: [approval(8, ada, 1), approval(9, ada, 1)] },
    offChain: { reviews: [approval(8, ada, 50)] },
    tooFar: { commits: Array.from({ length: 21 }, (_, i) => followUp(i + 2)) },
  });
});

test("every commit after the approval must be a verified factory follow-up", async (t) => {
  t.mock.method(console, "log", () => {});
  const good = followUp(2);
  const withMessage = (message) => ({
    commits: [followUp(2, { commit: { ...good.commit, message } }), followUp(3)],
  });
  const withCommit = (extra) => ({ commits: [followUp(2, extra), followUp(3)] });
  await expectDenied({
    human: withCommit({ author: ben }),
    unknownAuthor: withCommit({ author: null }),
    committer: withCommit({ committer: bot }),
    unverified: withCommit({ commit: { ...good.commit, verification: { verified: false } } }),
    noTrailer: withMessage("fix: follow up"),
    otherTrailer: withCommit({ approvalId: 99 }),
    inlineTrailer: withMessage("fix: see Shepherd-Approval: 8"),
    twoTrailers: withMessage("fix: x\n\nShepherd-Approval: 8\nShepherd-Approval: 9"),
    foreignMerge: withCommit({ parents: [sha(1), sha(77)] }),
    secondParentOnly: {
      reviews: [approval(8, ada, 1000)],
      commits: [followUp(2, { parents: [sha(77), MAIN] })],
    },
    octopus: withCommit({ parents: [sha(1), MAIN, sha(77)] }),
    root: withCommit({ parents: [] }),
  });
});

test("carry-forward never covers changes under .github/", async (t) => {
  t.mock.method(console, "log", () => {});
  const ci = { filename: ".github/workflows/e2e-local.yml" };
  const renamed = { filename: "old.yml", previous_filename: ci.filename };
  await expectDenied({
    commit: { commits: [followUp(2, { files: [ci] }), followUp(3)] },
    commitRename: { commits: [followUp(2), followUp(3, { files: [renamed] })] },
    truncated: { commits: [followUp(2, { files: Array(300).fill({ filename: "a" }) })] },
    paged: { link: '<https://api.github.com/x?page=2>; rel="next"' },
    missing: { commits: [followUp(2, { files: undefined })] },
    overall: { files: [ci] },
    overallRename: { files: [renamed] },
    overallLate: { files: [...Array(150).fill({ filename: "a" }), ci] },
    overallShort: { live: edit((pull) => (pull.changed_files = 2)) },
    directHead: { files: [ci], reviews: [approval(8, ada, 3)] },
  });
});

test("carry-forward fails closed on API errors", async (t) => {
  t.mock.method(console, "warn", () => {});
  const commits = [followUp(2, { parents: [sha(1), MAIN] })];
  for (const fail of ["get", "listReviews", "listFiles", "permission", "getCommit", "compare"]) {
    assert.equal(await carriedApproval(carryFixture({ commits, fail })), false, fail);
  }
  assert.equal(await carriedApproval(carryFixture({ commits })), true);
});

const job = (name, conclusion = "success") => ({
  name,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
});

function dedupeFixture(runs, { carryApproval = true, author = bot } = {}) {
  const deps = fixture({ original: { ...pr, user: author } });
  const workflowRuns = runs.map(({ status = "completed", number = 7 }, i) => ({
    id: i + 1,
    status,
    actor: bot,
    pull_requests: [{ number }],
  }));
  deps.github.rest.actions = {
    listWorkflowRuns: async () => ({ data: { workflow_runs: workflowRuns } }),
    listJobsForWorkflowRun: async ({ run_id }) => {
      const { jobs } = runs[run_id - 1];
      if (!jobs) throw new Error("HTTP 502");
      return { data: { jobs } };
    },
  };
  return { ...deps, workflow: "e2e-local.yml", carryApproval };
}

test("a review does not repeat a suite that already passed or is running", async (t) => {
  t.mock.method(console, "log", () => {});
  const passed = { jobs: [job("changes"), job("e2e-local")] };
  for (const runs of [
    [passed],
    [{ status: "in_progress", jobs: [job("changes"), job("e2e-local")] }],
    [{ status: "in_progress", jobs: [job("changes", null)] }],
    [{ status: "in_progress", jobs: [job("changes")] }],
    [{ status: "in_progress", jobs: [job("gate / wait", null)] }, passed],
  ])
    assert.equal(await approvedReview(dedupeFixture(runs)), false);
  assert.equal(await approvedReview(dedupeFixture([passed], { carryApproval: false })), true);
  assert.equal(await approvedReview(dedupeFixture([passed], { author: ben })), true);
});

test("a review still starts a suite that was deferred, failed or is unknown", async (t) => {
  t.mock.method(console, "warn", () => {});
  const deferred = [job("gate / decide"), job("changes", "skipped")];
  for (const runs of [
    [{ jobs: deferred }],
    [{ status: "in_progress", jobs: deferred }],
    [{ status: "queued", jobs: [job("gate / decide", null)] }],
    [{ jobs: [job("changes"), job("e2e-local", "failure")] }],
    [{ status: "in_progress", jobs: [job("changes"), job("e2e-local", "failure")] }],
    [{ jobs: [job("changes"), job("e2e-local (shard 1)", "cancelled")] }],
    [{ status: "in_progress", jobs: [job("changes", "failure")] }],
    [{}],
    [{ jobs: deferred }, { number: 9, jobs: [job("e2e-local")] }],
  ])
    assert.equal(await approvedReview(dedupeFixture(runs)), true);
});

test("workflows that carry approval keep the job names deduplication reads", () => {
  for (const suite of ["e2e-local", "e2e-vercel"]) {
    const source = readFileSync(new URL(`../workflows/${suite}.yml`, import.meta.url), "utf8");
    assert.match(source, /carry-approval: true/u);
    assert.match(source, /^ {4}name: changes$/mu);
    assert.ok(source.includes(`needs.route.outputs.run == 'true' && '${suite}' ||`));
  }
});
