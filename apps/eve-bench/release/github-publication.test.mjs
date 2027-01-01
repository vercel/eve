import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  COMMENT_MARKER,
  commentMarker,
  githubApi,
  main,
  publishComment,
  staleHeadReason,
} from "./github-publication.mjs";

test("the action publishes results for PR, review and issue-comment events", async () => {
  const action = await readFile(new URL("../action.yml", import.meta.url), "utf8");
  const step = action.split("- name: Update bot-owned PR comment")[1].split("- name:")[0];
  assert.match(
    step,
    /github.event.pull_request != null \|\| github.event_name == 'issue_comment'/u,
  );
});

const sha = "a".repeat(40);
const otherSha = "b".repeat(40);
const repository = { full_name: "example/agents", fork: false };
const event = { repository, pull_request: { number: 12, head: { sha } } };
const commentEvent = {
  repository,
  action: "created",
  issue: {
    number: 12,
    pull_request: { url: "https://api.github.com/repos/example/agents/pulls/12" },
  },
  comment: { body: "/benchmark codex" },
};
const pull = {
  number: 12,
  state: "open",
  base: { repo: repository },
  head: { sha, repo: repository },
};
const report = {
  manifest: { source: { revision: sha } },
  harnesses: ["eve"],
  results: { eve: { harness: "eve", provenance: { source: { revision: sha } } } },
};
const bot = { type: "Bot", login: "github-actions[bot]" };
const codexMarker = "<!-- eve-bench-candidate-comparison:codex -->";

function reportFor(harness, resultHarness = harness) {
  return {
    manifest: { source: { revision: sha } },
    harnesses: [harness],
    results: { [harness]: { harness: resultHarness, provenance: { source: { revision: sha } } } },
  };
}

function commentApi(comments = []) {
  const calls = [];
  const api = async (method, path, body) => {
    calls.push([method, path, body]);
    if (method === "GET" && path === "/repos/example/agents/pulls/12") return pull;
    if (method === "GET" && path === "/repos/example/agents/issues/12/comments?per_page=100&page=1")
      return comments;
    if (method === "POST" && path === "/repos/example/agents/issues/12/comments") {
      const created = { id: comments.length + 1, user: bot, body: body.body };
      comments.push(created);
      return created;
    }
    if (method === "PATCH") {
      const existing = comments.find(
        ({ id }) => path === `/repos/example/agents/issues/comments/${id}`,
      );
      assert.ok(existing, "only patch an existing comment");
      existing.body = body.body;
      return existing;
    }
    assert.fail(`unexpected API call: ${method} ${path}`);
  };
  return { api, calls, comments };
}

test("stale PR heads are rejected before comment mutation", async () => {
  assert.match(staleHeadReason(event, sha, "b".repeat(40)), /changed/u);
  const calls = [];
  const result = await publishComment({
    event,
    report,
    markdown: "report",
    api: async (method, path) => {
      calls.push([method, path]);
      return { ...pull, head: { ...pull.head, sha: otherSha } };
    },
  });
  assert.equal(result.status, "stale");
  assert.equal(calls.length, 1);
});

test("bot-owned comment creation and update are idempotent", async () => {
  const { api, calls, comments } = commentApi();
  assert.equal((await publishComment({ event, report, markdown: "first", api })).status, "created");
  assert.ok(comments[0].body.includes(COMMENT_MARKER));
  assert.equal(
    (await publishComment({ event, report, markdown: "first", api })).status,
    "unchanged",
  );
  assert.equal(
    (await publishComment({ event, report, markdown: "second", api })).status,
    "updated",
  );
  assert.equal(calls.filter(([method]) => method === "POST").length, 1);
  assert.equal(calls.filter(([method]) => method === "PATCH").length, 1);
});

test("versioned local eve results update the same harness comment without rewriting their identity", async () => {
  const local = reportFor("eve", "eve@prebuilt");
  const { api, comments } = commentApi();
  assert.equal(
    (await publishComment({ event, report: local, markdown: "local", api })).status,
    "created",
  );
  assert.match(comments[0].body, /<!-- eve-bench-candidate-comparison -->/);
  assert.equal(
    (await publishComment({ event, report: reportFor("eve"), markdown: "published", api })).status,
    "updated",
  );
  assert.equal(local.results.eve.harness, "eve@prebuilt");
  const conflict = reportFor("eve", "codex");
  assert.equal(
    (await publishComment({ event, report: conflict, markdown: "conflict", api })).status,
    "skipped",
  );
});

test("non-PR events never publish, including comments on ordinary issues", async () => {
  for (const nonPrEvent of [{ repository }, { ...commentEvent, issue: { number: 12 } }]) {
    const result = await publishComment({
      event: nonPrEvent,
      report,
      markdown: "x",
      api: async () => assert.fail("unexpected API call"),
    });
    assert.equal(result.status, "skipped");
  }
});

test("issue comments resolve the PR without a synthetic event and use report harness identity, not comment text", async () => {
  const { api, calls, comments } = commentApi();
  const result = await publishComment({ event: commentEvent, report, markdown: "report", api });
  assert.equal(result.status, "created");
  assert.deepEqual(calls[0], ["GET", "/repos/example/agents/pulls/12", undefined]);
  assert.equal(comments[0].body, `report\n\n${COMMENT_MARKER}`);
  assert.equal(commentEvent.pull_request, undefined);
});

test("result provenance and manifest-only provenance both support issue-comment publication", async () => {
  for (const candidateReport of [
    { ...reportFor("codex"), manifest: {} },
    { harnesses: ["codex"], manifest: reportFor("codex").manifest },
  ]) {
    const { api, comments } = commentApi();
    assert.equal(
      (
        await publishComment({
          event: commentEvent,
          report: candidateReport,
          markdown: "report",
          api,
        })
      ).status,
      "created",
    );
    assert.equal(comments[0].body, `report\n\n${codexMarker}`);
  }
});

test("issue-comment reruns reject stale tested heads before reading or mutating comments", async () => {
  const staleReport = structuredClone(report);
  staleReport.results["eve"].provenance.source.revision = otherSha;
  staleReport.manifest.source.revision = otherSha;
  const { api, calls } = commentApi();
  const result = await publishComment({
    event: commentEvent,
    report: staleReport,
    markdown: "report",
    api,
  });
  assert.equal(result.status, "stale");
  assert.match(result.reason, /changed/u);
  assert.equal(calls.length, 1);
});

test("pull_request publication still checks the original triggering head even when the live head matches", async () => {
  const trigger = { ...event, pull_request: { ...event.pull_request, head: { sha: otherSha } } };
  const { api, calls } = commentApi();
  const result = await publishComment({ event: trigger, report, markdown: "report", api });
  assert.equal(result.status, "stale");
  assert.match(result.reason, /triggering PR head/u);
  assert.equal(calls.length, 1);
});

test("closed, fork, cross-repository, and incomplete live PRs fail closed", async (t) => {
  const unsafePulls = {
    closed: { ...pull, state: "closed" },
    fork: { ...pull, head: { ...pull.head, repo: { ...repository, fork: true } } },
    "cross-repository head": {
      ...pull,
      head: { ...pull.head, repo: { full_name: "other/agents", fork: false } },
    },
    "cross-repository base": {
      ...pull,
      base: { repo: { full_name: "other/agents", fork: false } },
    },
    "wrong PR number": { ...pull, number: 13 },
    "missing state": { ...pull, state: undefined },
    "missing head repository": { ...pull, head: { sha } },
    "missing base repository": { ...pull, base: {} },
    "missing fork status": {
      ...pull,
      head: { ...pull.head, repo: { full_name: repository.full_name } },
    },
    "missing PR": null,
  };
  for (const [name, unsafePull] of Object.entries(unsafePulls)) {
    await t.test(name, async () => {
      for (const trigger of [event, commentEvent]) {
        const calls = [];
        const result = await publishComment({
          event: trigger,
          report,
          markdown: "report",
          api: async (method, path) => {
            calls.push([method, path]);
            assert.equal(method, "GET");
            assert.equal(path, "/repos/example/agents/pulls/12");
            return unsafePull;
          },
        });
        assert.equal(result.status, "skipped");
        assert.equal(calls.length, 1);
      }
    });
  }
});

test("invalid issue identities and missing or non-immutable candidate revisions never reach the API", async () => {
  for (const trigger of [
    { ...commentEvent, repository: undefined },
    { ...commentEvent, repository: { full_name: "example/agents/issues" } },
    ...[undefined, 0, -1, "12", 1.5].map((number) => ({
      ...commentEvent,
      issue: { ...commentEvent.issue, number },
    })),
  ]) {
    assert.equal(
      (
        await publishComment({
          event: trigger,
          report,
          markdown: "x",
          api: async () => assert.fail("unexpected API call"),
        })
      ).status,
      "skipped",
    );
  }
  for (const revision of [undefined, null, "", "main", "a".repeat(39), 123]) {
    const invalidReport = {
      harnesses: ["eve"],
      results: { eve: { harness: "eve", provenance: { source: { revision } } } },
    };
    const result = await publishComment({
      event: commentEvent,
      report: invalidReport,
      markdown: "x",
      api: async () => assert.fail("unexpected API call"),
    });
    assert.equal(result.status, "skipped");
    assert.match(result.reason, /candidate revision/u);
  }
});

test("invalid, missing, or conflicting harness identities never reach the API", async () => {
  const identities = [
    [undefined, undefined],
    ["codex", "eve"],
    ["eve", "codex"],
    ...["", null, 123, {}, "Codex", "unknown", "codex -->\n<!-- injected", "../codex"].flatMap(
      (invalid) => [
        [invalid, "eve"],
        ["eve", invalid],
        [invalid, undefined],
        [undefined, invalid],
      ],
    ),
  ];
  for (const [listedHarness, resultHarness] of identities) {
    const invalidReport = reportFor(listedHarness, resultHarness);
    const result = await publishComment({
      event: commentEvent,
      report: invalidReport,
      markdown: "x",
      api: async () => assert.fail("unexpected API call"),
    });
    assert.equal(result.status, "skipped");
    assert.match(result.reason, /harness/u);
  }
});

test("eve and Codex comments remain independent and idempotent across event types", async () => {
  const { api, calls, comments } = commentApi();
  const codexReport = reportFor("codex");
  assert.equal(
    (await publishComment({ event, report, markdown: "eve first", api })).status,
    "created",
  );
  assert.equal(
    (
      await publishComment({
        event: commentEvent,
        report: codexReport,
        markdown: "codex first",
        api,
      })
    ).status,
    "created",
  );
  assert.equal(
    (
      await publishComment({
        event: commentEvent,
        report: codexReport,
        markdown: "codex first",
        api,
      })
    ).status,
    "unchanged",
  );
  assert.equal(
    (
      await publishComment({
        event: commentEvent,
        report: codexReport,
        markdown: "codex second",
        api,
      })
    ).status,
    "updated",
  );
  assert.equal(comments[0].body, `eve first\n\n${COMMENT_MARKER}`);
  assert.equal(comments[1].body, `codex second\n\n${codexMarker}`);
  assert.equal(
    (await publishComment({ event: commentEvent, report, markdown: "eve second", api })).status,
    "updated",
  );
  assert.equal(
    (await publishComment({ event, report, markdown: "eve second", api })).status,
    "unchanged",
  );
  assert.equal(comments[0].body, `eve second\n\n${COMMENT_MARKER}`);
  assert.equal(comments[1].body, `codex second\n\n${codexMarker}`);
  assert.equal(calls.filter(([method]) => method === "POST").length, 2);
  assert.equal(calls.filter(([method]) => method === "PATCH").length, 2);
});

test("user-owned and other bots' marker comments are never updated", async () => {
  for (const [harness, marker] of [
    ["eve", COMMENT_MARKER],
    ["codex", codexMarker],
  ]) {
    const original = [
      { id: 1, user: { type: "User", login: "contributor" }, body: `user\n\n${marker}` },
      { id: 2, user: { type: "Bot", login: "another[bot]" }, body: `other bot\n\n${marker}` },
      {
        id: 3,
        user: { type: "User", login: "github-actions[bot]" },
        body: `not a bot\n\n${marker}`,
      },
    ];
    const { api, calls, comments } = commentApi(structuredClone(original));
    const args = { event: commentEvent, report: reportFor(harness), markdown: "report", api };
    assert.equal((await publishComment(args)).status, "created");
    assert.equal((await publishComment(args)).status, "unchanged");
    assert.deepEqual(comments.slice(0, 3), original);
    assert.equal(calls.filter(([method]) => method === "PATCH").length, 0);
    assert.equal(calls.filter(([method]) => method === "POST").length, 1);
  }
});

test("pagination finds an existing harness comment beyond the first page", async () => {
  const calls = [];
  const existing = { id: 101, user: bot, body: `old\n\n${codexMarker}` };
  const result = await publishComment({
    event: commentEvent,
    report: reportFor("codex"),
    markdown: "new",
    api: async (method, path, body) => {
      calls.push([method, path]);
      if (path === "/repos/example/agents/pulls/12") return pull;
      if (path.endsWith("page=1"))
        return Array.from({ length: 100 }, (_, id) => ({
          id,
          user: bot,
          body: `eve\n\n${COMMENT_MARKER}`,
        }));
      if (path.endsWith("page=2")) return [existing];
      assert.equal(method, "PATCH");
      assert.equal(path, "/repos/example/agents/issues/comments/101");
      assert.equal(body.body, `new\n\n${codexMarker}`);
      return existing;
    },
  });
  assert.deepEqual(result, { status: "updated", id: 101 });
  assert.equal(calls.length, 4);
});

test("pagination exhaustion fails closed without creating or updating a comment", async () => {
  let pages = 0;
  const result = await publishComment({
    event: commentEvent,
    report,
    markdown: "new",
    api: async (method, path) => {
      assert.equal(method, "GET");
      if (path === "/repos/example/agents/pulls/12") return pull;
      pages++;
      assert.ok(pages <= 10, "pagination must be bounded");
      assert.equal(path, `/repos/example/agents/issues/12/comments?per_page=100&page=${pages}`);
      return Array.from({ length: 100 }, (_, id) => ({
        id,
        user: bot,
        body: `old\n\n${COMMENT_MARKER}`,
      }));
    },
  });
  assert.equal(result.status, "skipped");
  assert.match(result.reason, /pagination limit/u);
  assert.equal(pages, 10);
});

test("a live PR lookup failure never proceeds to comment mutation", async () => {
  let calls = 0;
  await assert.rejects(
    publishComment({
      event: commentEvent,
      report,
      markdown: "x",
      api: async (method, path) => {
        calls++;
        assert.equal(method, "GET");
        assert.equal(path, "/repos/example/agents/pulls/12");
        throw new Error("PR lookup failed");
      },
    }),
    /PR lookup failed/u,
  );
  assert.equal(calls, 1);
});

test("the CLI posts comment.md (not report.md) as the PR comment body", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eve-bench-publication-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "report.json"), JSON.stringify(report));
  await writeFile(join(dir, "comment.md"), "# eve benchmark\n\ncompact\n");
  await writeFile(join(dir, "report.md"), "# eve benchmark\n\nfull report\n");
  await writeFile(join(dir, "event.json"), JSON.stringify(event));
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push([init.method, url, init.body ? JSON.parse(init.body) : undefined]);
    if (init.method === "GET" && url.endsWith("/pulls/12"))
      return new Response(JSON.stringify(pull), { status: 200 });
    if (init.method === "GET") return new Response("[]", { status: 200 });
    return new Response(JSON.stringify({ id: 1 }), { status: 201 });
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  process.env.GITHUB_TOKEN = "token";
  try {
    await main([join(dir, "report.json"), join(dir, "comment.md"), join(dir, "event.json")]);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.GITHUB_TOKEN;
  }
  const post = requests.find(([method]) => method === "POST");
  assert.equal(post[2].body, `# eve benchmark\n\ncompact\n\n${COMMENT_MARKER}`);
  await assert.rejects(
    main([]),
    /Usage: github-publication.mjs <report.json> <comment.md> <event.json>/u,
  );
  assert.equal(typeof githubApi("t"), "function");
});

test("comment markers keep swe-lean's existing keys and separate other datasets", () => {
  assert.equal(commentMarker("eve", "swe-lean"), COMMENT_MARKER);
  assert.equal(commentMarker("codex", "swe-lean"), codexMarker);
  assert.equal(
    commentMarker("eve", "deepswe-lean"),
    "<!-- eve-bench-candidate-comparison:deepswe-lean -->",
  );
  assert.equal(
    commentMarker("codex", "deepswe-lean"),
    "<!-- eve-bench-candidate-comparison:codex:deepswe-lean -->",
  );
});

test("runs on different datasets keep separate comments on one PR", async () => {
  const { api, comments } = commentApi();
  const withDataset = (name) => ({
    ...report,
    manifest: { ...report.manifest, dataset: { name, version: "v1" } },
  });
  assert.equal(
    (await publishComment({ event, report: withDataset("swe-lean"), markdown: "swe", api })).status,
    "created",
  );
  assert.equal(
    (await publishComment({ event, report: withDataset("deepswe-lean"), markdown: "deep", api }))
      .status,
    "created",
  );
  assert.equal(
    (
      await publishComment({
        event,
        report: withDataset("deepswe-lean"),
        markdown: "deep again",
        api,
      })
    ).status,
    "updated",
  );
  assert.deepEqual(
    comments.map(({ body }) => body),
    [
      `swe\n\n${COMMENT_MARKER}`,
      "deep again\n\n<!-- eve-bench-candidate-comparison:deepswe-lean -->",
    ],
  );
  const invalid = withDataset("deep --> <script>");
  assert.deepEqual(
    await publishComment({
      event,
      report: invalid,
      markdown: "x",
      api: async () => assert.fail("unexpected API call"),
    }),
    { status: "skipped", reason: "invalid dataset identity" },
  );
});
