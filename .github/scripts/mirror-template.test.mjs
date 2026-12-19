import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMirrorText,
  diffTemplateTrees,
  mirrorTemplate,
  parseGitIndexEntries,
} from "./mirror-template.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);
const SOURCE_SHA = "1234567890abcdef1234567890abcdef12345678";

function createFakeGitHub(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const parsedUrl = new URL(url);
    const key = `${method} ${parsedUrl.pathname}${parsedUrl.search}`;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: `${parsedUrl.pathname}${parsedUrl.search}`, body });
    const handler = routes[key];
    if (!handler) {
      return new Response(JSON.stringify({ message: `Unexpected ${key}` }), { status: 404 });
    }
    const result = typeof handler === "function" ? handler({ body, url: parsedUrl }) : handler;
    const status = result?.status ?? 200;
    const payload = result?.body !== undefined ? result.body : result;
    return new Response(JSON.stringify(payload), { status });
  };
  return { fetchImpl, calls };
}

test("parseGitIndexEntries preserves regular and executable modes and rejects symlinks", () => {
  const raw = [
    `100755 ${SHA_B} 0\tapps/templates/eve-board-factory-template/agent/lib/git/git`,
    `100644 ${SHA_A} 0\tapps/templates/eve-board-factory-template/README.md`,
    "",
  ].join("\0");

  assert.deepEqual(parseGitIndexEntries(raw, "apps/templates/eve-board-factory-template"), [
    {
      mode: "100644",
      sha: SHA_A,
      relPath: "README.md",
      fullPath: "apps/templates/eve-board-factory-template/README.md",
    },
    {
      mode: "100755",
      sha: SHA_B,
      relPath: "agent/lib/git/git",
      fullPath: "apps/templates/eve-board-factory-template/agent/lib/git/git",
    },
  ]);

  assert.throws(
    () =>
      parseGitIndexEntries(
        `120000 ${SHA_A} 0\tapps/templates/eve-board-factory-template/link\0`,
        "apps/templates/eve-board-factory-template",
      ),
    /Unsupported git mode 120000/u,
  );
});

test("diffTemplateTrees classifies added, modified, mode-only, deleted, and unchanged files", () => {
  const desired = [
    { relPath: "README.md", mode: "100644", sha: SHA_A },
    { relPath: "package.json", mode: "100644", sha: SHA_B },
    { relPath: "scripts/run", mode: "100755", sha: SHA_C },
    { relPath: "new.txt", mode: "100644", sha: SHA_D },
  ];
  const existing = [
    { path: "templates/factory/README.md", type: "blob", mode: "100644", sha: SHA_A },
    { path: "templates/factory/package.json", type: "blob", mode: "100644", sha: SHA_A },
    { path: "templates/factory/scripts/run", type: "blob", mode: "100644", sha: SHA_C },
    { path: "templates/factory/old.txt", type: "blob", mode: "100644", sha: SHA_D },
  ];

  const diff = diffTemplateTrees(desired, existing, "templates/factory");
  assert.deepEqual(
    diff.added.map((e) => e.targetPath),
    ["templates/factory/new.txt"],
  );
  assert.deepEqual(
    diff.modified.map((e) => e.targetPath),
    ["templates/factory/package.json"],
  );
  assert.deepEqual(
    diff.modeChangedOnly.map((e) => e.targetPath),
    ["templates/factory/scripts/run"],
  );
  assert.deepEqual(
    diff.deleted.map((e) => e.targetPath),
    ["templates/factory/old.txt"],
  );
});

test("mirrorTemplate uploads changed blobs, preserves executable modes, deletes stale files, signs commits via API, and opens a PR", async () => {
  const files = new Map([
    ["/repo/README.md", Buffer.from("# updated\n")],
    ["/repo/bin/tool", Buffer.from("#!/bin/sh\n")],
  ]);
  const localFiles = [
    { relPath: "README.md", mode: "100644", sha: SHA_B, absPath: "/repo/README.md" },
    { relPath: "bin/tool", mode: "100755", sha: SHA_C, absPath: "/repo/bin/tool" },
    { relPath: "same.txt", mode: "100644", sha: SHA_A, absPath: "/repo/same.txt" },
  ];

  const { fetchImpl, calls } = createFakeGitHub({
    "GET /repos/vercel/board/git/ref/heads/main": { object: { sha: "basecommit".padEnd(40, "0") } },
    [`GET /repos/vercel/board/git/commits/${"basecommit".padEnd(40, "0")}`]: {
      tree: { sha: "roottree".padEnd(40, "0") },
    },
    [`GET /repos/vercel/board/git/trees/${"roottree".padEnd(40, "0")}`]: {
      truncated: false,
      tree: [{ path: "templates", type: "tree", sha: "templatestree".padEnd(40, "0") }],
    },
    [`GET /repos/vercel/board/git/trees/${"templatestree".padEnd(40, "0")}`]: {
      truncated: false,
      tree: [{ path: "factory", type: "tree", sha: "factorytree".padEnd(40, "0") }],
    },
    [`GET /repos/vercel/board/git/trees/${"factorytree".padEnd(40, "0")}?recursive=1`]: {
      truncated: false,
      tree: [
        { path: "README.md", type: "blob", mode: "100644", sha: SHA_A },
        { path: "same.txt", type: "blob", mode: "100644", sha: SHA_A },
        { path: "removed.txt", type: "blob", mode: "100644", sha: SHA_D },
      ],
    },
    "GET /repos/vercel/board/pulls?state=open&head=vercel%3Amirror%2Feve-board-factory-template&base=main":
      [],
    "POST /repos/vercel/board/git/blobs": ({ body }) => ({
      sha: body.content === Buffer.from("# updated\n").toString("base64") ? SHA_B : SHA_C,
    }),
    "POST /repos/vercel/board/git/trees": { sha: "newtree".padEnd(40, "0") },
    "POST /repos/vercel/board/git/commits": { sha: "newcommit".padEnd(40, "0") },
    "GET /repos/vercel/board/git/ref/heads/mirror/eve-board-factory-template": { status: 404 },
    "POST /repos/vercel/board/git/refs": { ref: "refs/heads/mirror/eve-board-factory-template" },
    "POST /repos/vercel/board/pulls": {
      number: 99,
      html_url: "https://github.com/vercel/board/pull/99",
    },
  });

  const result = await mirrorTemplate({
    repoRoot: "/repo",
    sourceRepo: "vercel/eve",
    sourceSha: SOURCE_SHA,
    sourceDir: "apps/templates/eve-board-factory-template",
    targetOwner: "vercel",
    targetRepo: "board",
    targetDir: "templates/factory",
    mirrorBranch: "mirror/eve-board-factory-template",
    token: "ghs_test",
    fetchImpl,
    readFileImpl: (filePath) => files.get(filePath),
    localFiles,
  });

  assert.deepEqual(result, {
    status: "created",
    prNumber: 99,
    prUrl: "https://github.com/vercel/board/pull/99",
    commitSha: "newcommit".padEnd(40, "0"),
    added: 1,
    modified: 1,
    deleted: 1,
  });

  const treeCall = calls.find((c) => c.method === "POST" && c.path.endsWith("/git/trees"));
  assert.deepEqual(treeCall.body.tree, [
    { path: "templates/factory/bin/tool", mode: "100755", type: "blob", sha: SHA_C },
    { path: "templates/factory/README.md", mode: "100644", type: "blob", sha: SHA_B },
    { path: "templates/factory/removed.txt", mode: "100644", type: "blob", sha: null },
  ]);

  const commitCall = calls.find((c) => c.method === "POST" && c.path.endsWith("/git/commits"));
  assert.equal("author" in commitCall.body, false);
  assert.equal("committer" in commitCall.body, false);
});

test("mirrorTemplate skips duplicate commits when an open mirror PR already matches the new tree", async () => {
  const localFiles = [
    { relPath: "README.md", mode: "100644", sha: SHA_B, absPath: "/repo/README.md" },
  ];
  const baseCommitSha = "basecommit".padEnd(40, "0");
  const existingPrHeadSha = "prhead".padEnd(40, "0");
  const newTreeSha = "newtree".padEnd(40, "0");

  const { fetchImpl, calls } = createFakeGitHub({
    "GET /repos/vercel/board/git/ref/heads/main": { object: { sha: baseCommitSha } },
    [`GET /repos/vercel/board/git/commits/${baseCommitSha}`]: {
      tree: { sha: "roottree".padEnd(40, "0") },
    },
    [`GET /repos/vercel/board/git/trees/${"roottree".padEnd(40, "0")}`]: {
      truncated: false,
      tree: [],
    },
    "GET /repos/vercel/board/pulls?state=open&head=vercel%3Amirror%2Feve-board-factory-template&base=main":
      [
        {
          number: 42,
          html_url: "https://github.com/vercel/board/pull/42",
          head: { sha: existingPrHeadSha },
        },
      ],
    "POST /repos/vercel/board/git/blobs": { sha: SHA_B },
    "POST /repos/vercel/board/git/trees": { sha: newTreeSha },
    [`GET /repos/vercel/board/git/commits/${existingPrHeadSha}`]: {
      tree: { sha: newTreeSha },
      parents: [{ sha: baseCommitSha }],
    },
  });

  const result = await mirrorTemplate({
    repoRoot: "/repo",
    sourceRepo: "vercel/eve",
    sourceSha: SOURCE_SHA,
    sourceDir: "apps/templates/eve-board-factory-template",
    targetOwner: "vercel",
    targetRepo: "board",
    targetDir: "templates/factory",
    mirrorBranch: "mirror/eve-board-factory-template",
    token: "ghs_test",
    fetchImpl,
    readFileImpl: () => Buffer.from("# hi\n"),
    localFiles,
  });

  assert.equal(result.status, "up-to-date");
  assert.equal(result.prNumber, 42);
  assert.equal(
    calls.some((c) => c.method === "POST" && c.path.endsWith("/git/commits")),
    false,
  );
});

test("mirrorTemplate returns noop and closes a stale mirror PR when target main already matches", async () => {
  const localFiles = [
    { relPath: "README.md", mode: "100644", sha: SHA_A, absPath: "/repo/README.md" },
  ];
  const { fetchImpl, calls } = createFakeGitHub({
    "GET /repos/vercel/board/git/ref/heads/main": { object: { sha: "basecommit".padEnd(40, "0") } },
    [`GET /repos/vercel/board/git/commits/${"basecommit".padEnd(40, "0")}`]: {
      tree: { sha: "roottree".padEnd(40, "0") },
    },
    [`GET /repos/vercel/board/git/trees/${"roottree".padEnd(40, "0")}`]: {
      truncated: false,
      tree: [{ path: "templates", type: "tree", sha: "t1".padEnd(40, "0") }],
    },
    [`GET /repos/vercel/board/git/trees/${"t1".padEnd(40, "0")}`]: {
      truncated: false,
      tree: [{ path: "factory", type: "tree", sha: "t2".padEnd(40, "0") }],
    },
    [`GET /repos/vercel/board/git/trees/${"t2".padEnd(40, "0")}?recursive=1`]: {
      truncated: false,
      tree: [{ path: "README.md", type: "blob", mode: "100644", sha: SHA_A }],
    },
    "GET /repos/vercel/board/pulls?state=open&head=vercel%3Amirror%2Feve-board-factory-template&base=main":
      [{ number: 77, html_url: "https://github.com/vercel/board/pull/77", head: { sha: SHA_D } }],
    "POST /repos/vercel/board/issues/77/comments": { id: 1 },
    "PATCH /repos/vercel/board/pulls/77": { number: 77, state: "closed" },
  });

  const result = await mirrorTemplate({
    repoRoot: "/repo",
    sourceRepo: "vercel/eve",
    sourceSha: SOURCE_SHA,
    sourceDir: "apps/templates/eve-board-factory-template",
    targetOwner: "vercel",
    targetRepo: "board",
    targetDir: "templates/factory",
    mirrorBranch: "mirror/eve-board-factory-template",
    token: "ghs_test",
    fetchImpl,
    localFiles,
  });

  assert.deepEqual(result, {
    status: "noop",
    closedPrNumber: 77,
    added: 0,
    modified: 0,
    deleted: 0,
  });
  assert.equal(
    calls.some((c) => c.method === "PATCH" && c.path === "/repos/vercel/board/pulls/77"),
    true,
  );
});

test("mirrorTemplate fails closed when GitHub returns a truncated subtree", async () => {
  const localFiles = [
    { relPath: "README.md", mode: "100644", sha: SHA_A, absPath: "/repo/README.md" },
  ];
  const { fetchImpl } = createFakeGitHub({
    "GET /repos/vercel/board/git/ref/heads/main": { object: { sha: "basecommit".padEnd(40, "0") } },
    [`GET /repos/vercel/board/git/commits/${"basecommit".padEnd(40, "0")}`]: {
      tree: { sha: "roottree".padEnd(40, "0") },
    },
    [`GET /repos/vercel/board/git/trees/${"roottree".padEnd(40, "0")}`]: {
      truncated: false,
      tree: [{ path: "templates", type: "tree", sha: "t1".padEnd(40, "0") }],
    },
    [`GET /repos/vercel/board/git/trees/${"t1".padEnd(40, "0")}`]: {
      truncated: false,
      tree: [{ path: "factory", type: "tree", sha: "t2".padEnd(40, "0") }],
    },
    [`GET /repos/vercel/board/git/trees/${"t2".padEnd(40, "0")}?recursive=1`]: {
      truncated: true,
      tree: [],
    },
  });

  await assert.rejects(
    () =>
      mirrorTemplate({
        repoRoot: "/repo",
        sourceRepo: "vercel/eve",
        sourceSha: SOURCE_SHA,
        sourceDir: "apps/templates/eve-board-factory-template",
        targetOwner: "vercel",
        targetRepo: "board",
        targetDir: "templates/factory",
        mirrorBranch: "mirror/eve-board-factory-template",
        token: "ghs_test",
        fetchImpl,
        localFiles,
      }),
    /truncated recursive tree/u,
  );
});

test("mirrorTemplate dryRun performs no write API calls", async () => {
  const localFiles = [
    { relPath: "README.md", mode: "100644", sha: SHA_B, absPath: "/repo/README.md" },
  ];
  const { fetchImpl, calls } = createFakeGitHub({
    "GET /repos/vercel/board/git/ref/heads/main": { object: { sha: "basecommit".padEnd(40, "0") } },
    [`GET /repos/vercel/board/git/commits/${"basecommit".padEnd(40, "0")}`]: {
      tree: { sha: "roottree".padEnd(40, "0") },
    },
    [`GET /repos/vercel/board/git/trees/${"roottree".padEnd(40, "0")}`]: {
      truncated: false,
      tree: [],
    },
    "GET /repos/vercel/board/pulls?state=open&head=vercel%3Amirror%2Feve-board-factory-template&base=main":
      [],
  });

  const result = await mirrorTemplate({
    repoRoot: "/repo",
    sourceRepo: "vercel/eve",
    sourceSha: SOURCE_SHA,
    sourceDir: "apps/templates/eve-board-factory-template",
    targetOwner: "vercel",
    targetRepo: "board",
    targetDir: "templates/factory",
    mirrorBranch: "mirror/eve-board-factory-template",
    dryRun: true,
    fetchImpl,
    localFiles,
  });

  assert.equal(result.status, "dry-run");
  assert.equal(result.added, 1);
  assert.equal(
    calls.every((c) => c.method === "GET"),
    true,
  );
});

test("buildMirrorText names the configured baseBranch", () => {
  const { body } = buildMirrorText({
    sourceRepo: "vercel/eve",
    sourceSha: SOURCE_SHA,
    sourceDir: "apps/templates/eve-board-factory-template",
    targetDir: "templates/factory",
    baseBranch: "canary",
    addedCount: 1,
    modifiedCount: 2,
    deletedCount: 0,
    runUrl: "",
  });
  assert.match(body, /Changes vs `canary`: 1 added, 2 modified, 0 deleted/u);
});
