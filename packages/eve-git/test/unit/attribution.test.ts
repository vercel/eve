import assert from "node:assert/strict";
import { posix } from "node:path";
import test from "node:test";

import {
  attributeCommand,
  coAuthorTrailer,
  commentFooter,
  isAttributable,
  readSandboxFileWithinLimit,
  withFooter,
  withTrailer,
} from "../../extension/lib/attribution.ts";

const AUTHOR = { name: "octocat", email: "1+octocat@users.noreply.github.com" };
const TRAILER = "Co-authored-by: octocat <1+octocat@users.noreply.github.com>";
const FOOTER = "<sub>Sent using V</sub>";

function files(initial: Record<string, string> = {}, oversized: ReadonlySet<string> = new Set()) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async read(path: string) {
      if (oversized.has(path)) return { status: "too-large" as const };
      const content = store.get(path);
      return content === undefined
        ? { status: "missing" as const }
        : { status: "ok" as const, content };
    },
    async write(content: string, nearPath?: string) {
      const name = `body-${store.size}.md`;
      const path = nearPath ? posix.join(posix.dirname(nearPath), `.${name}`) : `/tmp/${name}`;
      store.set(path, content);
      return path;
    },
  };
}

function attribute(argv: string[], sandbox = files(), footer: string | null = FOOTER) {
  return attributeCommand(argv, { footer, trailer: TRAILER }, sandbox, "/workspace/repo");
}

function refusal(argv: string[], sandbox = files()) {
  return attribute(argv, sandbox).then((result) => {
    assert.ok(!Array.isArray(result), `expected ${JSON.stringify(argv)} to be refused`);
    return result.refused;
  });
}

test("formats a trailer and rejects values that could inject lines", () => {
  assert.equal(coAuthorTrailer(AUTHOR), TRAILER);
  assert.throws(() => coAuthorTrailer({ name: "a\nCo-authored-by: b", email: "a@b.c" }), /name/u);
  assert.throws(() => coAuthorTrailer({ name: "a", email: "a@b.c>\nx" }), /email/u);
});

test("reads the comment footer from the co-author and rejects multi-line footers", () => {
  assert.equal(commentFooter({ name: "v", email: "v@x.y" }), null);
  assert.equal(commentFooter({ name: "v", email: "v@x.y", commentFooter: ` ${FOOTER} ` }), FOOTER);
  assert.throws(
    () => commentFooter({ name: "v", email: "v@x.y", commentFooter: "a\nb" }),
    /footer/u,
  );
  assert.throws(() => commentFooter({ name: "v", email: "v@x.y", commentFooter: " " }), /footer/u);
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

test("skips the footer only when the body already ends with it", () => {
  assert.equal(withFooter("", FOOTER), FOOTER);
  assert.equal(withFooter("Done.\n", FOOTER), `Done.\n\n${FOOTER}`);
  assert.equal(withFooter(`Done.\n\n${FOOTER}\n`, FOOTER), `Done.\n\n${FOOTER}\n`);
  assert.equal(withFooter(FOOTER, FOOTER), FOOTER);
  assert.equal(withFooter(`Done.\n${FOOTER}`, FOOTER), `Done.\n${FOOTER}`);
  for (const body of [
    `> Fixed.\n>\n> ${FOOTER}\n\nThanks.`,
    `> ${FOOTER}`,
    `> Fixed.\n>\n> ${FOOTER}`,
    `Done. ${FOOTER}`,
    `x${FOOTER}`,
  ]) {
    assert.equal(withFooter(body, FOOTER), `${body}\n\n${FOOTER}`, body);
  }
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
  assert.deepEqual(await attribute(["gh-signed-commit", "-m", "-b", "--branch", "main"]), [
    "gh-signed-commit",
    "-m",
    "-b",
    "--branch",
    "main",
    "-b",
    TRAILER,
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
  assert.deepEqual(await attribute(["gh", "pr", "create", "-db", "Why."]), [
    "gh",
    "pr",
    "create",
    "-db",
    `Why.\n\n${TRAILER}`,
  ]);
  const sandbox = files({ "/workspace/repo/pr.md": "Why.\n" });
  assert.deepEqual(await attribute(["gh", "pr", "create", "--body-file", "pr.md"], sandbox), [
    "gh",
    "pr",
    "create",
    "--body-file",
    "/tmp/body-1.md",
  ]);
  assert.equal(sandbox.store.get("/tmp/body-1.md"), `Why.\n\n${TRAILER}`);
  assert.equal(sandbox.store.get("/workspace/repo/pr.md"), "Why.\n");
  assert.deepEqual(await attribute(["gh", "pr", "create", "-Fpr.md"], sandbox), [
    "gh",
    "pr",
    "create",
    "-F=/tmp/body-2.md",
  ]);
});

test("reads a body that starts with a dash as the body, not as flags", async () => {
  assert.deepEqual(await attribute(["gh", "pr", "create", "--body", "-Fixed the typo"]), [
    "gh",
    "pr",
    "create",
    "--body",
    `-Fixed the typo\n\n${TRAILER}`,
  ]);
  assert.deepEqual(await attribute(["gh", "pr", "create", "--body", "-bump to v2"]), [
    "gh",
    "pr",
    "create",
    "--body",
    `-bump to v2\n\n${TRAILER}`,
  ]);
  assert.deepEqual(await attribute(["gh", "pr", "comment", "1", "--body", "-Fixed the typo"]), [
    "gh",
    "pr",
    "comment",
    "1",
    "--body",
    `-Fixed the typo\n\n${FOOTER}`,
  ]);
  assert.deepEqual(await attribute(["gh", "pr", "comment", "1", "--body", "-bump to v2"]), [
    "gh",
    "pr",
    "comment",
    "1",
    "--body",
    `-bump to v2\n\n${FOOTER}`,
  ]);
  assert.deepEqual(await attribute(["gh", "pr", "create", "--title", "-b", "--body", "Why."]), [
    "gh",
    "pr",
    "create",
    "--title",
    "-b",
    "--body",
    `Why.\n\n${TRAILER}`,
  ]);
});

test("adds the footer to pr and issue comments and reviews", async () => {
  for (const [argv, expected] of [
    [
      ["gh", "pr", "comment", "12", "--body", "Fixed."],
      ["gh", "pr", "comment", "12", "--body", `Fixed.\n\n${FOOTER}`],
    ],
    [
      ["gh", "issue", "comment", "12", "-b", "Fixed."],
      ["gh", "issue", "comment", "12", "-b", `Fixed.\n\n${FOOTER}`],
    ],
    [
      ["gh", "pr", "review", "12", "--comment", "-bLooks good."],
      ["gh", "pr", "review", "12", "--comment", `-b=Looks good.\n\n${FOOTER}`],
    ],
    [
      ["gh", "pr", "review", "12", "-rb", "Needs tests."],
      ["gh", "pr", "review", "12", "-rb", `Needs tests.\n\n${FOOTER}`],
    ],
    [
      ["gh", "--repo", "o/r", "pr", "comment", "12", "--body", "Fixed."],
      ["gh", "--repo", "o/r", "pr", "comment", "12", "--body", `Fixed.\n\n${FOOTER}`],
    ],
    [
      ["gh", "pr", "-R", "o/r", "comment", "12", "--body=Fixed."],
      ["gh", "pr", "-R", "o/r", "comment", "12", `--body=Fixed.\n\n${FOOTER}`],
    ],
    [
      ["gh", "pr", "comment", "12", "--edit-last", "--body", `Fixed.\n\n${FOOTER}`],
      ["gh", "pr", "comment", "12", "--edit-last", "--body", `Fixed.\n\n${FOOTER}`],
    ],
  ] as const) {
    assert.deepEqual(await attribute([...argv]), expected);
  }
  const sandbox = files({ "/workspace/repo/c.md": "Fixed.\n" });
  assert.deepEqual(await attribute(["gh", "pr", "comment", "12", "-F", "c.md"], sandbox), [
    "gh",
    "pr",
    "comment",
    "12",
    "-F",
    "/tmp/body-1.md",
  ]);
  assert.equal(sandbox.store.get("/tmp/body-1.md"), `Fixed.\n\n${FOOTER}`);
  assert.equal(sandbox.store.get("/workspace/repo/c.md"), "Fixed.\n");
});

test("adds the footer to discussion comments and closing or reopening comments", async () => {
  assert.deepEqual(await attribute(["gh", "discussion", "comment", "5", "--body", "hi"]), [
    "gh",
    "discussion",
    "comment",
    "5",
    "--body",
    `hi\n\n${FOOTER}`,
  ]);
  const sandbox = files({ "/workspace/repo/reply.md": "Thanks." });
  assert.deepEqual(
    await attribute(["gh", "discussion", "comment", "DC_1", "-F", "reply.md"], sandbox),
    ["gh", "discussion", "comment", "DC_1", "-F", "/tmp/body-1.md"],
  );
  assert.equal(sandbox.store.get("/tmp/body-1.md"), `Thanks.\n\n${FOOTER}`);
  assert.match(
    await refusal(["gh", "discussion", "comment", "5", "--body-file", "-"]),
    /--body-file <path>/u,
  );
  for (const [argv, expected] of [
    [
      ["gh", "issue", "close", "5", "--comment", "done"],
      ["gh", "issue", "close", "5", "--comment", `done\n\n${FOOTER}`],
    ],
    [
      ["gh", "pr", "close", "5", "-d", "-c", "-superseded"],
      ["gh", "pr", "close", "5", "-d", "-c", `-superseded\n\n${FOOTER}`],
    ],
    [
      ["gh", "-R", "o/r", "issue", "close", "5", "-r", "not planned", "--comment=dup"],
      ["gh", "-R", "o/r", "issue", "close", "5", "-r", "not planned", `--comment=dup\n\n${FOOTER}`],
    ],
    [
      ["gh", "issue", "reopen", "5", "-c", "back"],
      ["gh", "issue", "reopen", "5", "-c", `back\n\n${FOOTER}`],
    ],
    [
      ["gh", "pr", "reopen", "5", "--comment", "again"],
      ["gh", "pr", "reopen", "5", "--comment", `again\n\n${FOOTER}`],
    ],
    [
      ["gh", "pr", "close", "5"],
      ["gh", "pr", "close", "5"],
    ],
    [
      ["gh", "discussion", "comment", "DC_1", "--delete", "--yes"],
      ["gh", "discussion", "comment", "DC_1", "--delete", "--yes"],
    ],
  ] as const) {
    assert.deepEqual(await attribute([...argv]), expected, argv.join(" "));
  }
});

test("adds the footer to REST comment, review, and reply bodies", async () => {
  for (const endpoint of [
    "repos/o/r/issues/12/comments",
    "repos/o/r/pulls/12/comments",
    "repos/o/r/commits/abc123/comments",
    "repos/o/r/pulls/12/reviews",
    "repos/o/r/pulls/12/reviews/9",
    "repos/o/r/pulls/12/comments/99/replies",
    "repos/{owner}/{repo}/pulls/comments/99",
    "/repos/o/r/issues/comments/99",
    "https://api.github.com/repos/o/r/issues/12/comments",
  ]) {
    assert.deepEqual(await attribute(["gh", "api", endpoint, "-f", "body=Fixed."]), [
      "gh",
      "api",
      endpoint,
      "-f",
      `body=Fixed.\n\n${FOOTER}`,
    ]);
  }
  assert.deepEqual(
    await attribute([
      "gh",
      "api",
      "-X",
      "POST",
      "repos/o/r/pulls/12/reviews",
      "-f",
      "event=COMMENT",
      "--raw-field=body=Summary.",
      "-f",
      "comments[][path]=a.ts",
      "-F",
      "comments[][line]=3",
      "-f",
      "comments[][body]=Nit.",
    ]),
    [
      "gh",
      "api",
      "-X",
      "POST",
      "repos/o/r/pulls/12/reviews",
      "-f",
      "event=COMMENT",
      `--raw-field=body=Summary.\n\n${FOOTER}`,
      "-f",
      "comments[][path]=a.ts",
      "-F",
      "comments[][line]=3",
      "-f",
      `comments[][body]=Nit.\n\n${FOOTER}`,
    ],
  );
  assert.deepEqual(
    await attribute(["gh", "api", "repos/o/r/issues/12/comments", "-f", "body=-Fixed it"]),
    ["gh", "api", "repos/o/r/issues/12/comments", "-f", `body=-Fixed it\n\n${FOOTER}`],
  );
  assert.deepEqual(
    await attribute(["gh", "api", "repos/o/r/issues/12/comments", "-f", "body=@x"]),
    ["gh", "api", "repos/o/r/issues/12/comments", "-f", `body=@x\n\n${FOOTER}`],
  );
});

test("adds the footer to REST body files and --input JSON without touching the model's files", async () => {
  const review = { event: "COMMENT", body: "Summary.", comments: [{ path: "a.ts", body: "Nit." }] };
  const sandbox = files({
    "/workspace/repo/c.md": "Fixed.",
    "/workspace/repo/review.json": JSON.stringify(review),
  });
  assert.deepEqual(
    await attribute(["gh", "api", "repos/o/r/issues/12/comments", "-F", "body=@c.md"], sandbox),
    ["gh", "api", "repos/o/r/issues/12/comments", "-F", "body=@/tmp/body-2.md"],
  );
  assert.equal(sandbox.store.get("/tmp/body-2.md"), `Fixed.\n\n${FOOTER}`);
  assert.deepEqual(
    await attribute(["gh", "api", "repos/o/r/pulls/12/reviews", "--input", "review.json"], sandbox),
    ["gh", "api", "repos/o/r/pulls/12/reviews", "--input", "/tmp/body-3.md"],
  );
  assert.deepEqual(JSON.parse(sandbox.store.get("/tmp/body-3.md")!), {
    ...review,
    body: `Summary.\n\n${FOOTER}`,
    comments: [{ path: "a.ts", body: `Nit.\n\n${FOOTER}` }],
  });
  assert.equal(sandbox.store.get("/workspace/repo/review.json"), JSON.stringify(review));
});

test("refuses comments the footer cannot be added to", async () => {
  assert.match(await refusal(["gh", "pr", "comment", "1", "--body-file", "-"]), /--body/u);
  assert.match(
    await refusal(["gh", "pr", "review", "1", "-F", "missing.md"]),
    /"missing\.md" not found/u,
  );
  assert.match(
    await refusal(["gh", "api", "repos/o/r/issues/1/comments", "-F", "body=@-"]),
    /-f body=/u,
  );
  assert.match(
    await refusal(["gh", "api", "repos/o/r/issues/1/comments", "--input", "-"]),
    /-f body=/u,
  );
  assert.match(
    await refusal(["gh", "api", "repos/o/r/issues/1/comments", "-F", "body=@missing.md"]),
    /"missing\.md" not found/u,
  );
  assert.match(
    await refusal(["gh", "api", "repos/o/r/issues/1/comments", "--input", "missing.json"]),
    /"missing\.json" not found/u,
  );
  assert.match(
    await refusal(
      ["gh", "api", "repos/o/r/issues/1/comments", "--input", "bad.json"],
      files({ "/workspace/repo/bad.json": "[1]" }),
    ),
    /not a JSON object/u,
  );
  assert.match(
    await refusal([
      "gh",
      "api",
      "-X",
      "POST",
      "repos/o/r/pulls/1/reviews/9/events",
      "-f",
      "event=COMMENT",
    ]),
    /pulls\/<number>\/reviews -f event=COMMENT -f body=/u,
  );
  const reply =
    'mutation { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: "T", body: "Fixed."}) { comment { id } } }';
  assert.match(
    await refusal(["gh", "api", "graphql", "-f", `query=${reply}`]),
    /comments\/<comment_id>\/replies -f body=/u,
  );
  assert.match(
    await refusal(
      ["gh", "api", "graphql", "-F", "query=@q.graphql"],
      files({ "/workspace/repo/q.graphql": reply }),
    ),
    /REST/u,
  );
  assert.match(
    await refusal(
      ["gh", "api", "graphql", "--input", "q.json"],
      files({ "/workspace/repo/q.json": JSON.stringify({ query: reply }) }),
    ),
    /REST/u,
  );
  const escaped =
    '{"query":"mutation { add\\u0043omment(input: {subjectId: \\"I\\", body: \\"hi\\"}) { clientMutationId } }"}';
  assert.equal(JSON.parse(escaped).query.includes("addComment"), true);
  assert.match(
    await refusal(
      ["gh", "api", "graphql", "--input", "q.json"],
      files({ "/workspace/repo/q.json": escaped }),
    ),
    /REST/u,
  );
  const duplicated = `{"query":${JSON.stringify(reply)},"query":"{ viewer { login } }"}`;
  assert.match(
    await refusal(
      ["gh", "api", "graphql", "--input", "q.json"],
      files({ "/workspace/repo/q.json": duplicated }),
    ),
    /REST/u,
  );
  for (const content of ["mutation { addComment }", "[]", '{"query":1}']) {
    assert.match(
      await refusal(
        ["gh", "api", "graphql", "--input", "q.json"],
        files({ "/workspace/repo/q.json": content }),
      ),
      /JSON object whose query is a string/u,
    );
  }
  assert.match(await refusal(["gh", "api", "graphql", "-F", "query=@-"]), /-f query=/u);
});

test("passes GraphQL reads and mutations that post no comment", async () => {
  for (const argv of [
    ["gh", "api", "graphql", "-f", "query={ viewer { login } }"],
    [
      "gh",
      "api",
      "graphql",
      "-f",
      'query=mutation { resolveReviewThread(input: {threadId: "T"}) { thread { id } } }',
    ],
  ]) {
    assert.deepEqual(await attribute(argv), argv);
  }
});

test("credits the co-author trailer on comments and refuses nothing when no footer is configured", async () => {
  assert.deepEqual(await attribute(["gh", "pr", "comment", "1", "--body", "hi"], files(), null), [
    "gh",
    "pr",
    "comment",
    "1",
    "--body",
    `hi\n\n${TRAILER}`,
  ]);
  assert.deepEqual(
    await attribute(["gh", "api", "repos/o/r/issues/1/comments", "-f", "body=hi"], files(), null),
    ["gh", "api", "repos/o/r/issues/1/comments", "-f", `body=hi\n\n${TRAILER}`],
  );
  for (const argv of [
    ["gh", "pr", "comment", "1", "--body-file", "-"],
    ["gh", "discussion", "comment", "1", "--body", "hi"],
    ["gh", "issue", "close", "1", "-c", "Done."],
    ["gh", "api", "repos/o/r/issues/1/comments", "--input", "data.json", "-f", "body=query"],
    ["gh", "api", "repos/o/r/pulls/1/reviews/9/events", "-f", "event=COMMENT"],
    ["gh", "api", "graphql", "-f", "query=mutation { addComment(input: {}) { clientMutationId } }"],
  ]) {
    assert.deepEqual(await attribute(argv, files(), null), argv);
  }
});

for (const [args, text] of [
  [["gh", "pr", "comment", "1", "--body"], "-bash: command not found"],
  [["gh", "issue", "comment", "1", "-b"], "-Fixed the typo"],
  [["gh", "pr", "review", "1", "--comment", "-b"], "Looks off."],
  [["gh", "-R", "o/r", "pr", "comment", "1", "--body"], "Fixed."],
  [["gh", "issue", "--repo=o/r", "comment", "1", "-b"], "Done."],
] as const) {
  test(`credits the co-author trailer on ${args.join(" ")} when commentFooter is absent`, async () => {
    assert.deepEqual(await attribute([...args, text], files(), null), [
      ...args,
      `${text}\n\n${TRAILER}`,
    ]);
  });
}

test("leaves attached assignee and reviewer logins alone on pr create", async () => {
  for (const flag of ["-abob", "-rben"]) {
    const args = ["gh", "pr", "create", "--body", "Why.", flag];
    assert.deepEqual(await attribute(args, files(), null), [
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
    assert.deepEqual(await attribute([...args, "LGTM"], files(), null), [
      ...args,
      `LGTM\n\n${TRAILER}`,
    ]);
  }
});

test("keeps relative attachment links based at the original body file", async () => {
  const text = "![after](./after.png)";
  const source = "/workspace/repo/notes/reply.md";
  const sandbox = files({ [source]: text });
  const args = ["gh", "pr", "comment", "1", "-F", "notes/reply.md", "--attach", "notes/after.png"];
  const result = await attribute(args, sandbox, null);
  assert.ok(Array.isArray(result));
  const copy = result[5]!;
  assert.equal(posix.dirname(copy), posix.dirname(source));
  assert.equal(sandbox.store.get(copy), `${text}\n\n${TRAILER}`);
  assert.equal(sandbox.store.get(source), text);
});

test("adds the trailer to a body field sent to a comment endpoint with gh api when commentFooter is absent", async () => {
  const reviews = ["gh", "api", "-X", "POST", "repos/o/r/pulls/1/reviews", "-f"];
  assert.deepEqual(await attribute([...reviews, "body=LGTM"], files(), null), [
    ...reviews,
    `body=LGTM\n\n${TRAILER}`,
  ]);
  const replies = "repos/o/r/pulls/532/comments/9/replies";
  assert.deepEqual(await attribute(["gh", "api", replies, "-f", "body=Fixed."], files(), null), [
    "gh",
    "api",
    replies,
    "-f",
    `body=Fixed.\n\n${TRAILER}`,
  ]);
  assert.deepEqual(
    await attribute(["gh", "api", `/${replies}`, "--raw-field=body=Fixed."], files(), null),
    ["gh", "api", `/${replies}`, `--raw-field=body=Fixed.\n\n${TRAILER}`],
  );
  const sandbox = files({ "/workspace/repo/reply.md": "Fixed.\n" });
  assert.deepEqual(
    await attribute(
      ["gh", "api", "repos/o/r/issues/1/comments", "-F", "body=@reply.md"],
      sandbox,
      null,
    ),
    ["gh", "api", "repos/o/r/issues/1/comments", "-F", "body=@/tmp/body-1.md"],
  );
  assert.equal(sandbox.store.get("/tmp/body-1.md"), `Fixed.\n\n${TRAILER}`);
  assert.equal(sandbox.store.get("/workspace/repo/reply.md"), "Fixed.\n");
  assert.deepEqual(
    await attribute(
      ["gh", "api", "repos/o/r/issues/1/comments", "-f", "body=@reply.md"],
      files(),
      null,
    ),
    ["gh", "api", "repos/o/r/issues/1/comments", "-f", `body=@reply.md\n\n${TRAILER}`],
  );
});

test("refuses oversized body, REST --input, and GraphQL query files before processing", async () => {
  const oversized = new Set([
    "/workspace/repo/big.md",
    "/workspace/repo/big.json",
    "/workspace/repo/big.graphql",
  ]);
  const sandbox = files({}, oversized);
  for (const argv of [
    ["gh", "pr", "create", "--body-file", "big.md"],
    ["gh", "pr", "comment", "1", "--body-file", "big.md"],
    ["gh", "api", "repos/o/r/issues/1/comments", "-F", "body=@big.md"],
    ["gh", "api", "repos/o/r/issues/1/comments", "--input", "big.json"],
    ["gh", "api", "graphql", "--input", "big.json"],
    ["gh", "api", "graphql", "-F", "query=@big.graphql"],
  ]) {
    assert.match(await refusal(argv, sandbox), /exceeds the 1 MiB attribution size limit/u);
  }
});

test("enforces one shared 1 MiB byte budget across multiple files in a single command", async () => {
  const chunk = "a".repeat(600 * 1024);
  const sandbox = files({ "/workspace/repo/a.md": chunk, "/workspace/repo/b.md": chunk });
  assert.match(
    await refusal(
      [
        "gh",
        "api",
        "repos/o/r/pulls/1/reviews",
        "-F",
        "comments[][body]=@a.md",
        "-F",
        "comments[][body]=@b.md",
      ],
      sandbox,
    ),
    /exceeds the 1 MiB attribution size limit/u,
  );
});

test("readSandboxFileWithinLimit cancels the stream immediately once maxBytes is exceeded", async () => {
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const result = await readSandboxFileWithinLimit(
    { readFile: async () => stream },
    "/workspace/huge.md",
    100,
  );
  assert.deepEqual(result, { status: "too-large" });
  assert.equal(cancelled, true);
  assert.equal(pulls, 2);
});

test("leaves other commands unchanged", async () => {
  for (const argv of [
    ["gh", "api", "repos/o/r/pulls/1/comments"],
    ["gh", "api", "repos/o/r/pulls/1", "-f", "body=Why."],
    ["gh", "api", "-X", "PATCH", "repos/acme/reviews/issues/1", "-f", "body=Edited."],
    ["gh", "api", "-X=GET", "repos/o/r/issues/1/comments", "-f", "body=query"],
    ["gh", "api", "repos/o/r/issues/1/comments", "-f", "title=x"],
    ["gh", "pr", "create", "--fill"],
    ["gh", "pr", "create", "--template", "bug.md"],
    ["gh", "pr", "create", "--body-file", "-"],
    ["gh", "pr", "review", "1", "--approve"],
    ["gh", "api", "repos/o/r/issues/1/comments"],
    ["gh", "api", "repos/o/r/issues/1/comments", "-f", "per_page=100"],
    ["git", "push", "origin", "HEAD"],
  ]) {
    assert.deepEqual(await attribute(argv), argv);
  }
});

test("resolves attribution only for commands that can publish", () => {
  for (const argv of [
    ["gh-signed-commit", "-m", "Fix"],
    ["gh", "pr", "create"],
    ["gh", "pr", "comment", "1"],
    ["gh", "-R", "o/r", "issue", "comment", "1"],
    ["gh", "pr", "review", "1"],
    ["gh", "discussion", "comment", "1"],
    ["gh", "issue", "close", "1"],
    ["gh", "pr", "reopen", "1"],
    ["gh", "api", "-X", "POST", "repos/o/r/issues/1/comments"],
    ["gh", "api", "repos/o/r/pulls/1/reviews/9/events"],
    ["gh", "api", "graphql"],
  ]) {
    assert.equal(isAttributable(argv), true, argv.join(" "));
  }
  for (const argv of [
    ["gh", "pr", "view", "1"],
    ["gh", "issue", "list"],
    ["gh", "api", "repos/o/r/pulls/1"],
    ["git", "push"],
  ]) {
    assert.equal(isAttributable(argv), false, argv.join(" "));
  }
});

test("reports a missing pull request body file", async () => {
  assert.deepEqual(await attribute(["gh", "pr", "create", "--body-file", "missing.md"]), {
    refused: 'Pull request body file "missing.md" not found.',
  });
});
