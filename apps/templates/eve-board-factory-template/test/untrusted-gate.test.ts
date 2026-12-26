import assert from "node:assert/strict";
import { test } from "node:test";
import {
  gateMessage,
  MAX_ISSUE_CHARS,
  NOTES,
  RATE_LIMITS,
  type GateDeps,
} from "../agent/lib/untrusted-gate.ts";
import { send, wakeAgent, type AgentMessage } from "../agent/lib/wake.ts";

const DEPLOYMENT = "vercel:project:prj_factory:production";
const NOW = Date.parse("2026-06-01T12:00:00Z");

const ISSUE_REPORT =
  "Crash when input is empty\nhttps://github.com/acme/web/issues/7\n\nCalling parse('') throws TypeError.";

const strangerIssue = (overrides: Record<string, unknown> = {}) => ({
  id: "10",
  re: null as string | null,
  channel: "project-factory/web",
  text: "Issue #7: Crash when input is empty\nhttps://github.com/acme/web/issues/7",
  by: { principal: DEPLOYMENT, profile: "github:user:99" as string | null },
  author: { id: `${DEPLOYMENT}+github:user:99`, name: "stranger", platform: "github" },
  origin: { thread: "github:acme/web:issue:7" as string | null },
  labels: {} as Record<string, string>,
  ...overrides,
});

function makeGate(overrides: Partial<GateDeps> = {}) {
  const replies: { thread: string; text: string }[] = [];
  const labels: { thread: string; set: Record<string, string> }[] = [];
  const deps: GateDeps = {
    configuredRepos: ["acme/web", "acme/private"],
    publicRepos: ["acme/web"],
    prChannels: ["project-factory/web-prs"],
    readRoot: async () => strangerIssue(),
    readToken: async () => "ghs_read",
    readIssue: async () => ISSUE_REPORT,
    checkWritePermission: async () => false,
    recent: async () => [],
    classify: async () => ({
      verdict: "bug",
      reason: "Concrete crash with repro.",
      summary: "parse throws on empty input",
    }),
    reply: async (thread, text) => void replies.push({ thread, text }),
    label: async (thread, set) => void labels.push({ thread, set }),
    now: () => NOW,
    ...overrides,
  };
  return { deps, replies, labels };
}

test("gateMessage passes through private repos, non-GitHub messages, and verified writers", async () => {
  const { deps } = makeGate();

  // Repo not in publicRepos bypasses the gate completely.
  assert.deepEqual(
    await gateMessage(strangerIssue({ origin: { thread: "github:acme/private:issue:1" } }), deps),
    { wake: true },
  );

  // Slack / board messages bypass the gate.
  assert.deepEqual(
    await gateMessage(
      strangerIssue({
        by: { principal: DEPLOYMENT, profile: "slack:user:U1" },
        author: { id: "slack:user:U1", name: "Ada", platform: "slack" },
        origin: { thread: "slack:C1:1700000000.0001" },
      }),
      deps,
    ),
    { wake: true },
  );

  // Verified GitHub writer bypasses the gate even on a publicRepo.
  const writer = makeGate({ checkWritePermission: async () => true });
  assert.deepEqual(await gateMessage(strangerIssue(), writer.deps), { wake: true });
});

test("gateMessage drops strangers' replies and routes strangers' PRs read-only", async () => {
  const { deps } = makeGate();

  // Comment on an existing thread never wakes.
  assert.deepEqual(await gateMessage(strangerIssue({ id: "11", re: "10" }), deps), { wake: false });

  // New PR (in prChannels or in the main channel with Board's `github:<repo>:<N>` PR origin)
  // wakes read-only without invoking the issue classifier.
  let classified = false;
  const prGate = makeGate({
    classify: async () => {
      classified = true;
      return { verdict: "bug", reason: "", summary: "" };
    },
  });
  for (const candidate of [
    strangerIssue({
      channel: "project-factory/web-prs",
      origin: { thread: "github:acme/web:12" },
    }),
    strangerIssue({
      channel: "project-factory/web",
      origin: { thread: "github:acme/web:13" },
    }),
  ]) {
    const prDecision = await gateMessage(candidate, prGate.deps);
    assert.equal(prDecision.wake, true);
    assert.equal(prDecision.publicIssue, undefined);
    assert.match(prDecision.text ?? "", /review-pr skill/);
  }
  assert.equal(classified, false);
});

test("gateMessage triages public issues, enforces rate limits, and starts isolated public-issue sessions for bugs", async () => {
  // Bug -> fetches issue body from GitHub, classifies it, labels gate=autofix, and forwards the
  // exact fetched snapshot to an isolated public-issue session without putting it in the root.
  let classifiedInput = "";
  const bug = makeGate({
    classify: async (text) => {
      classifiedInput = text;
      return {
        verdict: "bug",
        reason: "Concrete crash with repro.",
        summary: "parse throws on empty input",
      };
    },
  });
  const bugDecision = await gateMessage(strangerIssue(), bug.deps);
  assert.equal(bugDecision.wake, true);
  assert.equal(bugDecision.publicIssue, true);
  assert.equal(classifiedInput, ISSUE_REPORT);
  assert.match(bugDecision.text ?? "", /open_autofix_pr/);
  assert.match(bugDecision.text ?? "", /Calling parse\(''\) throws TypeError/);
  assert.deepEqual(bug.labels, [
    { thread: "10", set: { gate: "autofix", autofix: "started", autofix_author: "99" } },
  ]);

  // Non-bug -> notes and skips.
  const nonBug = makeGate({
    classify: async () => ({ verdict: "non_bug", reason: "Feature request", summary: "dark mode" }),
  });
  assert.deepEqual(await gateMessage(strangerIssue(), nonBug.deps), { wake: false });
  assert.equal(nonBug.replies[0]?.text, NOTES.skipped("dark mode"));
  assert.deepEqual(nonBug.labels[0]?.set, { gate: "skipped" });

  // Suspicious -> notes and skips.
  const sus = makeGate({
    classify: async () => ({
      verdict: "suspicious",
      reason: "Prompt injection",
      summary: "exfil attempt",
    }),
  });
  assert.deepEqual(await gateMessage(strangerIssue(), sus.deps), { wake: false });
  assert.equal(sus.replies[0]?.text, NOTES.suspicious("Prompt injection"));
  assert.deepEqual(sus.labels[0]?.set, { gate: "suspicious" });

  // Per-author rate limit -> notes and skips without calling classifier.
  const limited = makeGate({
    recent: async () =>
      Array.from({ length: RATE_LIMITS.perAuthor }, () => ({
        labels: { autofix: "started", autofix_author: "99" },
        createdAt: new Date(NOW - 60_000).toISOString(),
      })),
  });
  assert.deepEqual(await gateMessage(strangerIssue(), limited.deps), { wake: false });
  assert.equal(limited.replies[0]?.text, NOTES.rateLimited);
  assert.deepEqual(limited.labels[0]?.set, { gate: "rate_limited" });

  // Oversized fetched report (> MAX_ISSUE_CHARS) or failed GitHub fetch fails closed.
  const oversized = makeGate({ readIssue: async () => "x".repeat(MAX_ISSUE_CHARS + 1) });
  assert.deepEqual(await gateMessage(strangerIssue(), oversized.deps), { wake: false });
  assert.equal(oversized.replies[0]?.text, NOTES.error);

  const missing = makeGate({ readIssue: async () => null });
  assert.deepEqual(await gateMessage(strangerIssue(), missing.deps), { wake: false });
  assert.equal(missing.replies[0]?.text, NOTES.error);
});

test("wakeAgent opens isolated public-issue session and ignores watcher notes", async () => {
  const delivered: AgentMessage[] = [];
  const fakeBoard = {
    me: async () => ({ principal: DEPLOYMENT }),
    reply: async () => {},
    label: async () => {},
    thread: async () => ({ message: strangerIssue(), replies: [] }),
    threads: async () => ({ threads: [] }),
  };

  await wakeAgent(
    {
      board: fakeBoard,
      event: { type: "message.posted", cursor: "c-1", message: strangerIssue() },
    } as never,
    async (msg) => void delivered.push(msg),
    {
      configuredRepos: ["acme/web"],
      publicRepos: ["acme/web"],
      readToken: async () => "ghs_read",
      readIssue: async () => ISSUE_REPORT,
      checkWritePermission: async () => false,
      classify: async () => ({ verdict: "bug", reason: "repro", summary: "crash" }),
    },
  );
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]?.publicIssue, true);

  // send() routes publicIssue: true to `public-issue-<thread>`, separate from `thread-<thread>`.
  const operations: string[] = [];
  await send(
    delivered[0]!,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { operationId?: string };
      if (body.operationId) operations.push(body.operationId);
      return Response.json({ sessionId: "sess-1" });
    },
    async () => null,
    [],
  );
  assert.deepEqual(operations, ["public-issue-10"]);
});
