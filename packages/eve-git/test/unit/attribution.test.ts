import assert from "node:assert/strict";
import { posix } from "node:path";
import test from "node:test";

import { attributeCommand, coAuthorTrailer, withTrailer } from "../../extension/lib/attribution.ts";

const AUTHOR = { name: "octocat", email: "1+octocat@users.noreply.github.com" };
const TRAILER = "Co-authored-by: octocat <1+octocat@users.noreply.github.com>";

function files(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async readTextFile({ path }: { path: string }) {
      return store.get(path) ?? null;
    },
    async writeTextFile({ content, path }: { content: string; path: string }) {
      store.set(path, content);
    },
  };
}

async function attribute(argv: string[], sandbox = files()) {
  const result = await attributeCommand(
    argv,
    () => AUTHOR,
    sandbox,
    "/workspace/repo",
    "/tmp/body.md",
  );
  return "argv" in result ? result.argv : result;
}

test("formats a trailer and rejects values that could inject lines", () => {
  assert.equal(coAuthorTrailer(AUTHOR), TRAILER);
  assert.throws(() => coAuthorTrailer({ name: "a\nCo-authored-by: b", email: "a@b.c" }), /name/u);
  assert.throws(() => coAuthorTrailer({ name: "a", email: "a@b.c>\nx" }), /email/u);
});

test("appends the trailer once", () => {
  assert.equal(withTrailer("", TRAILER), TRAILER);
  assert.equal(withTrailer("Fix it.\n", TRAILER), `Fix it.\n\n${TRAILER}`);
  assert.equal(withTrailer(`Fix it.\n\n${TRAILER}`, TRAILER), `Fix it.\n\n${TRAILER}`);
});

test("extends an existing trailer block so earlier co-authors still count", () => {
  const existing = "Fix it.\n\nCo-authored-by: A <a@x.y>\n";
  assert.equal(withTrailer(existing, TRAILER), `Fix it.\n\nCo-authored-by: A <a@x.y>\n${TRAILER}`);
  assert.equal(withTrailer("Note: details", TRAILER), `Note: details\n\n${TRAILER}`);
  assert.equal(
    withTrailer("Fix it.\n\nSee: this is prose\nacross lines", TRAILER),
    `Fix it.\n\nSee: this is prose\nacross lines\n\n${TRAILER}`,
  );
});

test("adds the trailer to signed commit bodies", async () => {
  assert.deepEqual(await attribute(["gh-signed-commit", "--repo", "o/r", "-m", "Fix"]), [
    "gh-signed-commit",
    "--repo",
    "o/r",
    "-m",
    "Fix",
    "-b",
    TRAILER,
  ]);
  assert.deepEqual(await attribute(["gh-signed-commit", "-m", "Fix", "-b", "A", "-b", "Why."]), [
    "gh-signed-commit",
    "-m",
    "Fix",
    "-b",
    "A",
    "-b",
    `Why.\n\n${TRAILER}`,
  ]);
});

test("adds the trailer to pull request bodies without touching the model's file", async () => {
  assert.deepEqual(await attribute(["gh", "pr", "create", "--body=Why."]), [
    "gh",
    "pr",
    "create",
    `--body=Why.\n\n${TRAILER}`,
  ]);
  assert.deepEqual(await attribute(["gh", "pr", "create", "-bWhy."]), [
    "gh",
    "pr",
    "create",
    `-b=Why.\n\n${TRAILER}`,
  ]);
  assert.deepEqual(await attribute(["gh", "pr", "create", "-b=Why."]), [
    "gh",
    "pr",
    "create",
    `-b=Why.\n\n${TRAILER}`,
  ]);
  const sandbox = files({ "/workspace/repo/pr.md": "Why.\n" });
  assert.deepEqual(await attribute(["gh", "pr", "create", "--body-file", "pr.md"], sandbox), [
    "gh",
    "pr",
    "create",
    "--body-file",
    "/tmp/body.md",
  ]);
  assert.equal(sandbox.store.get("/tmp/body.md"), `Why.\n\n${TRAILER}`);
  assert.equal(sandbox.store.get("/workspace/repo/pr.md"), "Why.\n");
  assert.deepEqual(await attribute(["gh", "pr", "create", "-Fpr.md"], sandbox), [
    "gh",
    "pr",
    "create",
    "-F=/tmp/body.md",
  ]);
});

for (const [args, text] of [
  [["gh", "pr", "comment", "1", "--body"], "-bash: command not found"],
  [["gh", "issue", "comment", "1", "-b"], "-Fixed the typo"],
  [["gh", "pr", "review", "1", "--comment", "-b"], "Looks off."],
  [["gh", "-R", "o/r", "pr", "comment", "1", "--body"], "Fixed."],
  [["gh", "issue", "--repo=o/r", "comment", "1", "-b"], "Done."],
] as const) {
  test(`attributes the literal body of ${args.join(" ")}`, async () => {
    assert.deepEqual(await attribute([...args, text]), [...args, `${text}\n\n${TRAILER}`]);
  });
}

test("leaves attached assignee and reviewer logins alone on pr create", async () => {
  for (const flag of ["-abob", "-rben"]) {
    const args = ["gh", "pr", "create", "--body", "Why.", flag];
    assert.deepEqual(await attribute(args), [
      "gh",
      "pr",
      "create",
      "--body",
      `Why.\n\n${TRAILER}`,
      flag,
    ]);
  }
});

test("treats -a and -r as switches on pr review", async () => {
  for (const flag of ["-a", "-r"]) {
    const args = ["gh", "pr", "review", "1", flag, "-b"];
    assert.deepEqual(await attribute([...args, "LGTM"]), [...args, `LGTM\n\n${TRAILER}`]);
  }
});

test("keeps relative attachment links based at the original body file", async () => {
  const text = "![after](./after.png)";
  const source = "/workspace/repo/notes/reply.md";
  const sandbox = files({ [source]: text });
  const args = ["gh", "pr", "comment", "1", "-F", "notes/reply.md", "--attach", "notes/after.png"];
  const result = await attribute(args, sandbox);
  assert.ok(Array.isArray(result));
  const copy = result[5]!;
  assert.equal(posix.dirname(copy), posix.dirname(source));
  assert.equal(sandbox.store.get(copy), `${text}\n\n${TRAILER}`);
  assert.equal(sandbox.store.get(source), text);
});

test("adds the trailer to a body field sent to a comment endpoint with gh api", async () => {
  const reviews = ["gh", "api", "-X", "POST", "repos/o/r/pulls/1/reviews", "-f"];
  assert.deepEqual(await attribute([...reviews, "body=LGTM"]), [
    ...reviews,
    `body=LGTM\n\n${TRAILER}`,
  ]);
  const replies = "repos/o/r/pulls/532/comments/9/replies";
  assert.deepEqual(await attribute(["gh", "api", replies, "-f", "body=Fixed."]), [
    "gh",
    "api",
    replies,
    "-f",
    `body=Fixed.\n\n${TRAILER}`,
  ]);
  assert.deepEqual(await attribute(["gh", "api", `/${replies}`, "--raw-field=body=Fixed."]), [
    "gh",
    "api",
    `/${replies}`,
    `--raw-field=body=Fixed.\n\n${TRAILER}`,
  ]);
  const sandbox = files({ "/workspace/repo/reply.md": "Fixed.\n" });
  assert.deepEqual(
    await attribute(["gh", "api", "repos/o/r/issues/1/comments", "-F", "body=@reply.md"], sandbox),
    ["gh", "api", "repos/o/r/issues/1/comments", "-F", "body=@/tmp/body.md"],
  );
  assert.equal(sandbox.store.get("/tmp/body.md"), `Fixed.\n\n${TRAILER}`);
  assert.equal(sandbox.store.get("/workspace/repo/reply.md"), "Fixed.\n");
  assert.deepEqual(
    await attribute(["gh", "api", "repos/o/r/issues/1/comments", "-f", "body=@reply.md"]),
    ["gh", "api", "repos/o/r/issues/1/comments", "-f", `body=@reply.md\n\n${TRAILER}`],
  );
});

test("leaves other commands unchanged", async () => {
  for (const argv of [
    ["gh", "api", "repos/o/r/pulls/1/comments"],
    ["gh", "api", "repos/o/r/pulls/1", "-f", "body=Why."],
    ["gh", "api", "-X", "PATCH", "repos/acme/reviews/issues/1", "-f", "body=Edited."],
    ["gh", "api", "-X=GET", "repos/o/r/issues/1/comments", "-f", "body=query"],
    ["gh", "api", "repos/o/r/issues/1/comments", "--input", "data.json", "-f", "body=query"],
    ["gh", "api", "repos/o/r/issues/1/comments", "-f", "title=x"],
    ["gh", "pr", "review", "1", "--approve"],
    ["gh", "pr", "create", "--fill"],
    ["gh", "pr", "create", "--template", "bug.md"],
    ["git", "push", "origin", "HEAD"],
  ]) {
    assert.deepEqual(await attribute(argv), argv);
  }
});

test("reports a missing pull request body file", async () => {
  assert.deepEqual(await attribute(["gh", "pr", "create", "--body-file", "missing.md"]), {
    missingBodyFile: "missing.md",
  });
});
