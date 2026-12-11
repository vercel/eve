import assert from "node:assert/strict";
import { test } from "node:test";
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
  // A GitHub message missing a parseable user ID or login still returns a sender so callers fail closed.
  assert.deepEqual(
    githubSender({
      by: { principal: "vercel:project:prj_1", profile: "github:user:unknown" },
      author: { id: "github:user:unknown", name: "unknown", platform: "github" },
      origin: { thread: "github:acme/web:7" },
    }),
    { login: "unknown", id: null },
  );
  assert.equal(
    githubSender({
      by: { principal: "vercel:project:prj_1", profile: "slack:user:U123" },
      author: { id: "slack:user:U123", name: "ada", platform: "slack" },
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
