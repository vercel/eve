import assert from "node:assert/strict";
import { test } from "node:test";
import { issueRepos, repoChannels } from "../app/api/board/[[...path]]/channels.ts";
import { acceptsWebhook, importIssue } from "../app/api/board/[[...path]]/github.ts";
import { issueWake } from "../agent/lib/issue-intake.ts";
import { send, wakeAgent, type AgentMessage } from "../agent/lib/wake.ts";
import { resolveGitHubAccess, syncCredentials } from "../agent/lib/credentials.ts";

const entry = { repo: "acme/web", channel: "project-factory/web" };
const root = {
  id: "10",
  channel: entry.channel,
  text: "Crash when loading an empty file",
  re: null,
  origin: { thread: "github:acme/web:issue:7" },
  by: { principal: "factory", profile: "github:user:123" },
};

test("filter before intake without consuming the original request or filtering another repo's PRs", async () => {
  const normal = "acme/docs";
  issueRepos.push(entry);
  repoChannels[entry.repo] = entry.channel;
  repoChannels[normal] = "project-factory/docs";
  try {
    const check = async (full_name: string, event: string, issue: object = {}) => {
      const body = JSON.stringify({ repository: { full_name }, issue });
      const request = new Request("https://example.com", {
        method: "POST",
        headers: { "x-github-event": event },
        body,
      });
      const accepted = await acceptsWebhook(request);
      assert.equal(await request.text(), body);
      return accepted;
    };
    assert.equal(await check("unrelated/repo", "issues"), false);
    assert.equal(await check(normal, "pull_request"), true);
    assert.equal(await check(entry.repo, "pull_request"), false);
    assert.equal(await check(entry.repo, "issue_comment", { pull_request: {} }), false);
    assert.equal(await check(entry.repo, "issues"), true);
    assert.equal(await check(entry.repo, "issue_comment"), true);
  } finally {
    issueRepos.pop();
    delete repoChannels[entry.repo];
    delete repoChannels[normal];
  }
});

test("ordinary sandbox tokens exclude issue-only repos even in the same organization", async () => {
  const normal = "acme/docs";
  const original = { ...repoChannels };
  for (const key of Object.keys(original)) delete repoChannels[key];
  issueRepos.push(entry);
  repoChannels[entry.repo] = entry.channel;
  repoChannels[normal] = "project-factory/docs";
  try {
    const getToken = async (
      _id: string,
      options: { authorizationDetails: { repositories: string[] }[] },
    ) => {
      assert.deepEqual(options.authorizationDetails[0]?.repositories, ["docs"]);
      return "scoped";
    };
    const view = {
      message: { by: { principal: "teammate", profile: null }, channel: repoChannels[normal] },
      replies: [],
    };
    const access = await resolveGitHubAccess(getToken as never, "10", view as never, "factory");
    assert.equal(access.github, "scoped");
  } finally {
    issueRepos.pop();
    delete repoChannels[entry.repo];
    delete repoChannels[normal];
    Object.assign(repoChannels, original);
  }
});

test("the opening event captures reproduction steps; later comments cannot start a report", async () => {
  const imported: unknown[] = [];
  for (const type of ["issue.opened", "comment"]) {
    await importIssue(entry.channel)({
      direction: "in",
      event: { type, title: "Crash", url: "url", raw: { issue: { body: "Open a file" } } },
      import: (...args: unknown[]) => imported.push(args),
    } as never);
  }
  assert.deepEqual(imported, [[entry.channel, { text: "Crash\nurl\n\nOpen a file" }], []]);
});

test("only a classified bug with autofix enabled starts an isolated report session", async () => {
  const board = {
    channel: () => ({ messages: async () => ({ messages: [] }) }),
    label: async () => {},
    reply: async () => {},
  };
  const wake = (message: object, autofix: boolean, verdict: "bug" | "other" | "suspicious") =>
    issueWake(
      { board, event: { type: "message.posted", cursor: "c", message } } as never,
      { ...entry, autofix },
      "factory",
      async () => verdict,
    );
  assert.equal(await wake(root, false, "bug"), undefined);
  assert.equal(await wake(root, true, "other"), undefined);
  assert.equal(await wake(root, true, "suspicious"), undefined);
  assert.equal(await wake({ ...root, text: "x".repeat(10000) }, true, "bug"), undefined);
  assert.equal(await wake({ ...root, re: "10" }, true, "bug"), undefined);
  const report = await wake(root, true, "bug");
  const discussion = await wake(
    {
      ...root,
      id: "11",
      re: "10",
      origin: { thread: "slack:C123:1.2" },
      by: { principal: "factory", profile: "slack:user:U123" },
    },
    false,
    "other",
  );
  assert.ok(report && discussion);
  assert.match(report.text, /empty file/);
  const operations: string[] = [];
  for (const msg of [report, discussion])
    await send(
      msg,
      async (_url, init) => {
        const { operationId } = JSON.parse(String(init?.body));
        if (operationId) operations.push(operationId);
        return Response.json({ sessionId: "session" });
      },
      async () => null,
    );
  assert.deepEqual(operations, ["report-10", "discussion-10"]);
});

test("an issue session stays read-only even if a teammate replies while the sandbox runs", async () => {
  const access: unknown[] = [];
  const getToken = async (_connector: string, opts: { authorizationDetails: unknown }) => {
    access.push(opts.authorizationDetails);
    return "read-only";
  };
  await syncCredentials({
    issueRepo: entry,
    thread: root.id,
    force: true,
    now: 1,
    getToken: getToken as never,
    cache: { get: () => ({ until: 0, trigger: null }), set: () => {} },
    readThread: async () =>
      ({ message: root, replies: [{ by: { principal: "teammate", profile: null } }] }) as never,
    readMe: async () => ({ principal: "factory" }),
    getSandbox: async () => ({
      run: async () => ({ exitCode: 0, stderr: "" }),
      setNetworkPolicy: async (policy) => {
        assert.deepEqual(Object.keys((policy as { allow: object }).allow).sort(), [
          "api.github.com",
          "github.com",
        ]);
      },
    }),
  });
  assert.match(JSON.stringify(access), /contents:read/);
  assert.doesNotMatch(JSON.stringify(access), /:write/);

  // Even without issueTurn/issueRepo, a thread in an issueRepos channel still stays read-only.
  access.length = 0;
  await syncCredentials({
    configuredRepos: ["acme/other"],
    configuredIssueRepos: [entry],
    thread: root.id,
    force: true,
    now: 2,
    getToken: getToken as never,
    cache: { get: () => ({ until: 0, trigger: null }), set: () => {} },
    readThread: async () =>
      ({
        message: { ...root, origin: null },
        replies: [{ by: { principal: "teammate", profile: null } }],
      }) as never,
    readMe: async () => ({ principal: "factory" }),
    getSandbox: async () => ({
      run: async () => ({ exitCode: 0, stderr: "" }),
      setNetworkPolicy: async (policy) => {
        assert.deepEqual(Object.keys((policy as { allow: object }).allow).sort(), [
          "api.github.com",
          "github.com",
        ]);
      },
    }),
  });
  assert.match(JSON.stringify(access), /contents:read/);
  assert.doesNotMatch(JSON.stringify(access), /acme\/other|:write/);
});

test("wakeAgent skips watcher-authored triage replies in issueRepos channels", async () => {
  issueRepos.push(entry);
  try {
    const delivered: AgentMessage[] = [];
    await wakeAgent(
      {
        board: { me: async () => ({ principal: "factory" }) },
        event: {
          type: "message.posted",
          cursor: "c-wake",
          message: {
            id: "11",
            re: root.id,
            channel: entry.channel,
            by: { principal: "factory", profile: "wake" },
            origin: null,
            text: "Not a clear bug report. Waiting for team direction.",
          },
        },
      } as never,
      async (msg) => void delivered.push(msg),
    );
    assert.deepEqual(delivered, []);
  } finally {
    issueRepos.pop();
  }
});
