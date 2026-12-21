import assert from "node:assert/strict";
import { test } from "node:test";
import channel, { turnPolicyFor } from "../agent/channels/eve.ts";
import credentialsHook from "../agent/hooks/credentials.ts";
import {
  resolveGitHubAccess,
  syncCredentials,
  type CredentialCache,
} from "../agent/lib/credentials.ts";
import {
  githubScope,
  githubSender,
  hasRepoWritePermission,
  latestTrigger,
  threadRepos,
  type ThreadMessage,
} from "../lib/github.ts";

// What a thread's GitHub token covers: what agent/lib/credentials.ts asks Vercel Connect for each turn.

const REPOS = ["acme/factory", "acme/web", "other/api"];

// Where a root came from, as the board writes it: a GitHub PR or issue, a Slack thread, or nowhere (posted on the board).
const fromGitHub = (repo: string, n = 7) => ({ origin: { thread: `github:${repo}:${n}` } });
const fromSlack = { origin: { thread: "slack:C0123ABC:1727000000.123456" } };
const onTheBoard = { origin: null };

test("a thread from a GitHub PR or issue gets its own repo alone, from where the board says it came from", () => {
  assert.deepEqual(threadRepos(fromGitHub("acme/web"), REPOS), ["acme/web"]);
  assert.deepEqual(threadRepos(fromGitHub("Acme/Factory", 3), REPOS), ["acme/factory"]);
});

test("any other thread gets the repos the board brings in, not every repo the app is on", () => {
  assert.deepEqual(threadRepos(fromSlack, REPOS), REPOS);
  assert.deepEqual(threadRepos(onTheBoard, REPOS), REPOS);
});

test("a label can't widen a thread's token: anyone can set one, so only origin counts", () => {
  const labeled = { ...onTheBoard, labels: { pr: "evil/other#1", issue: "acme/secret#2" } };
  assert.deepEqual(threadRepos(labeled, REPOS), REPOS);
});

test("a GitHub thread from a repo outside the list, or a thread that couldn't be read, gets nothing", () => {
  assert.deepEqual(threadRepos(fromGitHub("evil/other"), REPOS), []);
  assert.deepEqual(threadRepos(null, REPOS), []);
});

test("Connect is asked for one org's repos, by name: the first repo's org", () => {
  assert.deepEqual(githubScope(["acme/factory", "acme/web", "other/api"]), [
    { type: "github_app_installation", org: "acme", repositories: ["factory", "web"] },
  ]);
});

test("no repos, no token", () => {
  assert.equal(githubScope([]), null);
});

test("githubSender identifies GitHub messages and returns null for board and Slack messages", () => {
  assert.deepEqual(
    githubSender({
      by: { principal: "vercel:project:prj_1", profile: "github:user:42" },
      author: { id: "github:user:42", name: "octocat", platform: "github" },
      origin: { thread: "github:acme/web:7" },
    }),
    { login: "octocat", id: 42 },
  );
  // Vercel board backend prefixes author.id and by.actor with `<principal>+github:user:<id>`.
  assert.deepEqual(
    githubSender({
      by: {
        actor: "vercel:project:prj_1:production+github:user:42",
        principal: "vercel:project:prj_1:production",
        profile: "github:user:42",
      },
      author: {
        id: "vercel:project:prj_1:production+github:user:42",
        name: "octocat",
        platform: "github",
      },
      origin: { thread: "github:acme/web:7" },
    }),
    { login: "octocat", id: 42 },
  );
  // Prefixed actor/author.id without by.profile, and ActorView without author.id, also resolve.
  assert.deepEqual(
    githubSender({
      by: {
        actor: "vercel:project:prj_1:production+github:user:42",
        principal: "vercel:project:prj_1:production",
        profile: null,
      },
      author: {
        id: "vercel:project:prj_1:production+github:user:42",
        name: "octocat",
        platform: "github",
      },
      origin: { thread: "github:acme/web:7" },
    }),
    { login: "octocat", id: 42 },
  );
  assert.deepEqual(
    githubSender({
      by: { principal: "vercel:project:prj_1:production", profile: "github:user:42" },
      author: { name: "octocat", platform: "github" },
      origin: { thread: "github:acme/web:7" },
    }),
    { login: "octocat", id: 42 },
  );
  // Local board direct external principal (no project wrapper).
  assert.deepEqual(
    githubSender({
      by: { actor: "github:user:42", principal: "github:user:42", profile: null },
      author: { name: "octocat", platform: "github" },
      origin: { thread: "github:acme/web:7" },
    }),
    { login: "octocat", id: 42 },
  );
  // A GitHub message missing a parseable user ID or login still returns a sender so callers fail closed.
  assert.deepEqual(
    githubSender({
      by: { principal: "vercel:project:prj_1", profile: "github:user:unknown" },
      author: {
        id: "vercel:project:prj_1+github:user:unknown",
        name: "unknown",
        platform: "github",
      },
      origin: { thread: "github:acme/web:7" },
    }),
    { login: "unknown", id: null },
  );
  assert.equal(
    githubSender({
      by: { principal: "vercel:project:prj_1", profile: "slack:user:U123" },
      author: { id: "vercel:project:prj_1+slack:user:U123", name: "ada", platform: "slack" },
      origin: { thread: "slack:C123:1.2" },
    }),
    null,
  );
  assert.equal(
    githubSender({
      by: { principal: "vercel:user:u_ada", profile: null },
      author: { id: "vercel:user:u_ada", name: "ada" },
      origin: null,
    }),
    null,
  );
});

test("latestTrigger skips agent messages and binds authorization to the latest external or team message", () => {
  const agentMsg: ThreadMessage = {
    by: { principal: "vercel:project:prj_1", profile: null },
    origin: null,
  };
  const strangerMsg: ThreadMessage = {
    by: { principal: "vercel:project:prj_1", profile: "github:user:99" },
    author: { id: "github:user:99", name: "stranger", platform: "github" },
    origin: { thread: "github:acme/web:7" },
  };
  const teammateMsg: ThreadMessage = {
    by: { principal: "vercel:user:u_ada", profile: null },
    author: { id: "vercel:user:u_ada", name: "ada" },
    origin: null,
  };
  const isAgent = (m: ThreadMessage) =>
    m.by.principal === "vercel:project:prj_1" && m.by.profile === null;

  // Stranger opens issue, agent replies -> still attributed to stranger.
  assert.equal(latestTrigger({ message: strangerMsg, replies: [agentMsg] }, isAgent), strangerMsg);
  // Teammate replies on board -> turn attributed to teammate.
  assert.equal(
    latestTrigger({ message: strangerMsg, replies: [agentMsg, teammateMsg, agentMsg] }, isAgent),
    teammateMsg,
  );
  // Stranger comments later on GitHub -> turn drops back to stranger.
  assert.equal(
    latestTrigger(
      { message: strangerMsg, replies: [teammateMsg, agentMsg, strangerMsg, agentMsg] },
      isAgent,
    ),
    strangerMsg,
  );
});

test("hasRepoWritePermission requires verified write, maintain, or admin permission and matching user ID", async () => {
  const check = (status: number, body: unknown) =>
    hasRepoWritePermission(
      "acme/web",
      { login: "alice", id: 42 },
      "ghs_read",
      async () => new Response(JSON.stringify(body), { status }),
    );

  assert.equal(await check(200, { permission: "write", user: { id: 42 } }), true);
  assert.equal(await check(200, { permission: "maintain", user: { id: 42 } }), true);
  assert.equal(await check(200, { permission: "admin", user: { id: 42 } }), true);
  // Read/triage org members and collaborators are rejected.
  assert.equal(await check(200, { permission: "triage", user: { id: 42 } }), false);
  assert.equal(await check(200, { permission: "read", user: { id: 42 } }), false);
  assert.equal(await check(200, { permission: "none", user: { id: 42 } }), false);
  // Mismatched numeric user ID or API errors fail closed.
  assert.equal(await check(200, { permission: "write", user: { id: 999 } }), false);
  assert.equal(await check(404, { message: "Not Found" }), false);
  assert.equal(
    await hasRepoWritePermission("acme/web", { login: "alice", id: null }, "ghs_read"),
    false,
  );
});

test("eve channel queues GitHub/default and public-issue wake-ups and steers Slack wake-ups into an active turn", () => {
  assert.equal((channel as { turnPolicy?: unknown }).turnPolicy, "queue");
  assert.equal(turnPolicyFor(null), "queue");
  assert.equal(turnPolicyFor({ board: { thread: "42" } }), "queue");
  assert.equal(turnPolicyFor({ board: { thread: "42", steer: true } }), "steer");
  assert.equal(turnPolicyFor({ board: { thread: "42", publicIssue: true, steer: true } }), "queue");
  assert.equal(typeof credentialsHook.events["turn.started"], "function");
  assert.equal(typeof credentialsHook.events["delivery.consumed"], "function");
});

test("syncCredentials caches by triggering message and downgrades immediately when a non-writer replies", async () => {
  const DEPLOYMENT = "vercel:project:prj_1:production";
  const writerMsg = {
    id: "msg_1",
    revision: 1,
    channel: "project-factory/web",
    by: {
      actor: `${DEPLOYMENT}+github:user:42`,
      principal: DEPLOYMENT,
      profile: "github:user:42",
    },
    author: {
      id: `${DEPLOYMENT}+github:user:42`,
      name: "alice",
      platform: "github",
    },
    origin: { thread: "github:acme/web:7" },
  };
  const strangerMsg = {
    id: "msg_2",
    revision: 1,
    channel: "project-factory/web",
    by: {
      actor: `${DEPLOYMENT}+github:user:99`,
      principal: DEPLOYMENT,
      profile: "github:user:99",
    },
    author: {
      id: `${DEPLOYMENT}+github:user:99`,
      name: "mallory",
      platform: "github",
    },
    origin: { thread: "github:acme/web:7" },
  };

  let currentView: { message: typeof writerMsg; replies: (typeof writerMsg)[] } | null = {
    message: writerMsg,
    replies: [],
  };
  let currentMe: { principal: string } | null = { principal: DEPLOYMENT };
  let cache: CredentialCache = { until: 0, trigger: null };
  const appliedPolicies: unknown[] = [];
  let tokenCalls = 0;

  const getToken = (async (
    _connector: string,
    opts?: { authorizationDetails?: { permissions?: string[] }[] },
  ) => {
    tokenCalls += 1;
    const hasReadOnlyPerms = Boolean(opts?.authorizationDetails?.[0]?.permissions?.length);
    return hasReadOnlyPerms ? "ghs_read_only" : "ghs_write";
  }) as never;

  const checkWritePermission = async (_repo: string, sender: { id: number | null }) =>
    sender.id === 42;

  const runSync = (force: boolean, now: number) =>
    syncCredentials({
      thread: "msg_1",
      force,
      now,
      cache: {
        get: () => cache,
        set: (next) => {
          cache = next;
        },
      },
      readThread: async () => currentView as never,
      readMe: async () => currentMe,
      getSandbox: async () => ({
        setNetworkPolicy: async (nextPolicy) => {
          appliedPolicies.push(nextPolicy);
        },
        run: async () => ({ exitCode: 0, stderr: "" }),
      }),
      getToken,
      configuredRepos: ["acme/web"],
      checkWritePermission,
    });

  const apiHeader = (p: unknown) =>
    (
      p as {
        allow?: {
          "api.github.com"?: { transform?: { headers?: { authorization?: string } }[] }[];
        };
      }
    ).allow?.["api.github.com"]?.[0]?.transform?.[0]?.headers?.authorization;

  // 1. Verified writer starts turn -> receives write token.
  await runSync(true, 1_000);
  assert.equal(appliedPolicies.length, 1);
  assert.equal(apiHeader(appliedPolicies[0]), "Bearer ghs_write");

  // 2. Non-forced refresh for the same writer message within expiry -> reuses cache.
  const callsAfterTurnStart = tokenCalls;
  await runSync(false, 2_000);
  assert.equal(appliedPolicies.length, 1);
  assert.equal(tokenCalls, callsAfterTurnStart);

  // 3. Non-writer comments on the issue -> non-forced refresh immediately downgrades to read-only.
  currentView = { message: writerMsg, replies: [strangerMsg] };
  await runSync(false, 3_000);
  assert.equal(appliedPolicies.length, 2);
  assert.equal(apiHeader(appliedPolicies[1]), "Bearer ghs_read_only");

  // 4. Subsequent non-forced call while stranger is still latest -> hits read-only cache.
  const callsAfterDowngrade = tokenCalls;
  await runSync(false, 4_000);
  assert.equal(appliedPolicies.length, 2);
  assert.equal(tokenCalls, callsAfterDowngrade);

  // 4b. A Slack/board message arriving mid-turn (force: false) must NEVER escalate an untrusted
  // turn from read-only to write; only the next turn's turn.started (force: true) can grant write.
  currentView = {
    message: writerMsg,
    replies: [
      strangerMsg,
      {
        id: "msg_3",
        revision: 1,
        by: {
          actor: "vercel:project:prj_1+slack:user:U1",
          principal: "vercel:project:prj_1",
          profile: "slack:user:U1",
        },
        author: { id: "slack:user:U1", name: "Ada", platform: "slack" },
        origin: { thread: "slack:C1:1700000000.0001" },
        channel: "project-factory/web",
      },
    ],
  };
  await runSync(false, 4_500);
  assert.equal(appliedPolicies.length, 3);
  assert.equal(apiHeader(appliedPolicies[2]), "Bearer ghs_read_only");
  await runSync(true, 4_600);
  assert.equal(appliedPolicies.length, 4);
  assert.equal(apiHeader(appliedPolicies[3]), "Bearer ghs_write");

  // 5. Board identity read fails -> fails closed and revokes all GitHub credentials,
  // but recovering on a subsequent non-forced refresh restores write access for the trusted turn.
  currentMe = null;
  await runSync(false, 5_000);
  assert.equal(appliedPolicies.length, 5);
  assert.equal(apiHeader(appliedPolicies[4]), undefined);
  assert.equal(cache.trigger, null);

  currentMe = { principal: "vercel:project:prj_1" };
  await runSync(false, 5_100);
  assert.equal(appliedPolicies.length, 6);
  assert.equal(apiHeader(appliedPolicies[5]), "Bearer ghs_write");

  // 6a. If turn.started (force: true) blips on a GitHub thread and a Slack reply arrives before
  // recovery, force: false must stay read-only so an untrusted GitHub turn can never escalate.
  currentMe = null;
  await runSync(true, 6_000);
  assert.equal(appliedPolicies.length, 7);
  assert.equal(apiHeader(appliedPolicies[6]), undefined);
  assert.equal(cache.writeAuthorized, undefined);

  currentMe = { principal: "vercel:project:prj_1" };
  await runSync(false, 6_100);
  assert.equal(appliedPolicies.length, 8);
  assert.equal(apiHeader(appliedPolicies[7]), "Bearer ghs_read_only");
  assert.equal(cache.writeAuthorized, false);

  // 6b. On a pure Slack/Board thread (no GitHub origin or messages), recovering after an initial
  // turn.started (force: true) lookup blip restores write credentials on force: false.
  currentView = {
    message: {
      id: "msg_slack_1",
      revision: 1,
      by: {
        actor: "vercel:project:prj_1+slack:user:U1",
        principal: "vercel:project:prj_1",
        profile: "slack:user:U1",
      },
      author: { id: "slack:user:U1", name: "Ada", platform: "slack" },
      origin: { thread: "slack:C1:1700000000.0002" },
      channel: "project-factory/web",
    },
    replies: [],
  };
  currentMe = null;
  await runSync(true, 6_200);
  assert.equal(appliedPolicies.length, 9);
  assert.equal(apiHeader(appliedPolicies[8]), undefined);
  assert.equal(cache.writeAuthorized, undefined);

  currentMe = { principal: "vercel:project:prj_1" };
  await runSync(false, 6_300);
  assert.equal(appliedPolicies.length, 10);
  assert.equal(apiHeader(appliedPolicies[9]), "Bearer ghs_write");
  assert.equal(cache.writeAuthorized, true);

  // 7. publicIssue: true always forces read-only GitHub token even on force: true with a writer trigger.
  await syncCredentials({
    publicIssue: true,
    thread: "msg_1",
    force: true,
    now: 6_400,
    cache: {
      get: () => cache,
      set: (next) => {
        cache = next;
      },
    },
    readThread: async () => currentView as never,
    readMe: async () => currentMe,
    getSandbox: async () => ({
      setNetworkPolicy: async (nextPolicy) => {
        appliedPolicies.push(nextPolicy);
      },
      run: async () => ({ exitCode: 0, stderr: "" }),
    }),
    getToken,
    configuredRepos: ["acme/web"],
    checkWritePermission,
  });
  assert.equal(apiHeader(appliedPolicies.at(-1)), "Bearer ghs_read_only");
  assert.equal(cache.writeAuthorized, false);

  // Also verify resolveGitHubAccess fails closed when deployment identity is missing.
  const failedAccess = await resolveGitHubAccess(
    getToken,
    "msg_1",
    currentView as never,
    null,
    ["acme/web"],
    checkWritePermission,
  );
  assert.deepEqual(failedAccess, { github: null, writeAuthorized: false });
});
