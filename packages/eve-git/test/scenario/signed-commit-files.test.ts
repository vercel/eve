import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, test } from "node:test";

import { GH_SIGNED_COMMIT_SOURCE } from "../../extension/lib/signed-commit.ts";
import { ENV, FAKE_GITHUB, git } from "./fake-github.ts";

const execFileAsync = promisify(execFile);

let dir: string;
let remote: string;
let work: string;
let log: string;
let script: string;
let preload: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "eve-git-file-safety-"));
  remote = join(dir, "remote.git");
  work = join(dir, "work");
  log = join(dir, "requests.jsonl");
  script = join(dir, "gh-signed-commit.cjs");
  preload = join(dir, "github.cjs");
  await writeFile(script, GH_SIGNED_COMMIT_SOURCE);
  await writeFile(preload, FAKE_GITHUB);
  await writeFile(log, "");
  await git(dir, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  await git(dir, "clone", "--quiet", remote, work);
  await writeFile(join(work, "file.txt"), "original\n");
  await writeFile(join(work, "existing.sh"), "#!/bin/sh\nexit 0\n");
  await chmod(join(work, "existing.sh"), 0o755);
  await symlink("file.txt", join(work, "existing-link"));
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", "fixture");
  await git(work, "push", "--quiet", "origin", "main");
  await git(work, "config", `url.${remote}.insteadOf`, "https://github.com/owner/repo");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("publishes literal stage-like paths and safely deletes non-regular entries", async () => {
  await writeFile(join(work, "file.txt"), "different staged contents\n");
  const paths = [
    "0:file.txt",
    "1:file.txt",
    "2:file.txt",
    "3:file.txt",
    ":file.txt",
    "line\nbreak.txt",
  ];
  for (const path of paths) await writeFile(join(work, path), `contents of ${path}\n`);
  await rm(join(work, "existing.sh"));
  await rm(join(work, "existing-link"));
  await git(work, "add", "-A");
  const expectedTree = await git(work, "write-tree");
  await writeFile(join(work, "untracked.txt"), "preserve me\n");

  const { stdout } = await publish();

  assert.equal(await git(remote, "rev-parse", "feature^{tree}"), expectedTree);
  assert.equal(await git(work, "rev-parse", "HEAD"), stdout.trim());
  assert.equal(await git(work, "status", "--porcelain"), "?? untracked.txt");
  for (const path of paths)
    assert.equal(await readFile(join(work, path), "utf8"), `contents of ${path}\n`);
  assert.equal(await readFile(join(work, "untracked.txt"), "utf8"), "preserve me\n");
});

test("edits an executable file and keeps its mode", async () => {
  await writeFile(join(work, "existing.sh"), "#!/bin/sh\nexit 1\n");
  await git(work, "add", "existing.sh");
  const expectedTree = await git(work, "write-tree");

  const { stdout } = await publish();

  assert.equal(await git(remote, "rev-parse", "feature^{tree}"), expectedTree);
  assert.equal(await git(work, "rev-parse", "HEAD"), stdout.trim());
  assert.equal(await git(work, "status", "--porcelain"), "");
});

test("fails without syncing when the published tree differs from the staged tree", async () => {
  await chmod(join(work, "file.txt"), 0o755);
  await git(work, "commit", "--quiet", "-am", "unpublished mode change");
  await writeFile(join(work, "file.txt"), "edited\n");
  await git(work, "add", "file.txt");
  const before = {
    tree: await git(work, "write-tree"),
    head: await git(work, "rev-parse", "HEAD"),
  };

  await assert.rejects(publish(), (error: unknown) => {
    const { code, stderr } = error as { code: number; stderr: string };
    assert.equal(code, 1);
    assert.match(stderr, /tree differs from the staged tree/u);
    return true;
  });

  assert.equal(await git(work, "write-tree"), before.tree);
  assert.equal(await git(work, "rev-parse", "HEAD"), before.head);
});

for (const kind of [
  "new executable",
  "mode change",
  "dropped executable bit",
  "new symlink",
  "type change",
  "submodule",
] as const) {
  test(`rejects a ${kind} before contacting GitHub and preserves the checkout`, async () => {
    let path = "changed";
    if (kind === "new executable") {
      await writeFile(join(work, path), "#!/bin/sh\nexit 1\n");
      await chmod(join(work, path), 0o755);
    } else if (kind === "mode change") {
      path = "file.txt";
      await chmod(join(work, path), 0o755);
    } else if (kind === "dropped executable bit") {
      path = "existing.sh";
      await chmod(join(work, path), 0o644);
    } else if (kind === "new symlink") {
      await symlink("file.txt", join(work, path));
    } else if (kind === "type change") {
      path = "existing-link";
      await rm(join(work, path));
      await writeFile(join(work, path), "regular file\n");
    }
    await git(work, "add", "-A");
    if (kind === "submodule") {
      await mkdir(join(work, path));
      await git(
        work,
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${await git(work, "rev-parse", "HEAD")},${path}`,
      );
    }
    await writeFile(join(work, "untracked.txt"), "preserve me\n");
    const before = {
      tree: await git(work, "write-tree"),
      head: await git(work, "rev-parse", "HEAD"),
      status: await git(work, "status", "--porcelain"),
    };

    await assert.rejects(publish(), (error: unknown) => {
      const { code, stderr } = error as { code: number; stderr: string };
      assert.equal(code, 1);
      assert.match(stderr, /cannot safely publish/u);
      assert.ok(stderr.includes(JSON.stringify(path)));
      assert.match(stderr, /signing key.*staged changes are preserved/u);
      return true;
    });

    assert.equal(await readFile(log, "utf8"), "");
    assert.equal(await git(work, "write-tree"), before.tree);
    assert.equal(await git(work, "rev-parse", "HEAD"), before.head);
    assert.equal(await git(work, "status", "--porcelain"), before.status);
    assert.equal(await readFile(join(work, "untracked.txt"), "utf8"), "preserve me\n");
    await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/feature"));
  });
}

async function publish(
  cwd = work,
  extraArgs: string[] = [],
  extraEnv: Record<string, string> = {},
) {
  return execFileAsync(
    process.execPath,
    [script, "--repo", "owner/repo", "--branch", "feature", "-m", "publish files", ...extraArgs],
    {
      cwd,
      env: {
        ...ENV,
        GH_TOKEN: "not-used",
        NODE_OPTIONS: `--require=${preload}`,
        FAKE_REMOTE: remote,
        FAKE_LOG: log,
        ...extraEnv,
      },
    },
  );
}

test("resolves branch and default base in one GraphQL call and keeps shallow clones shallow without fetching tags", async () => {
  await writeFile(join(work, "file.txt"), "second\n");
  await git(work, "add", "file.txt");
  await git(work, "commit", "--quiet", "-m", "second");
  await git(work, "-c", "tag.gpgsign=false", "tag", "v0.1.0", "HEAD~1");
  await git(work, "push", "--quiet", "--tags", "origin", "main");

  const shallowWork = join(dir, "shallow");
  await git(dir, "clone", "--quiet", "--depth", "1", "--no-tags", `file://${remote}`, shallowWork);
  await git(shallowWork, "config", `url.${remote}.insteadOf`, "https://github.com/owner/repo");
  await writeFile(join(shallowWork, "file.txt"), "shallow edit\n");
  await git(shallowWork, "add", "file.txt");
  const expectedTree = await git(shallowWork, "write-tree");

  const { stdout } = await publish(shallowWork);

  const requests = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; pathname: string });
  assert.deepEqual(
    requests.map((entry) => `${entry.method} ${entry.pathname}`),
    ["POST /graphql", "POST /repos/owner/repo/git/refs", "POST /graphql"],
  );
  assert.equal(await git(shallowWork, "rev-parse", "HEAD"), stdout.trim());
  assert.equal(await git(shallowWork, "rev-parse", "HEAD^{tree}"), expectedTree);
  assert.equal(await git(shallowWork, "rev-parse", "--is-shallow-repository"), "true");
  assert.equal(await git(shallowWork, "tag", "-l"), "");
});

test("rejects mismatched Signed-off-by trailer before creating branch or commit and preserves staged changes", async () => {
  await writeFile(join(work, "file.txt"), "edited\n");
  await git(work, "add", "file.txt");
  const before = {
    tree: await git(work, "write-tree"),
    head: await git(work, "rev-parse", "HEAD"),
    status: await git(work, "status", "--porcelain"),
  };

  await assert.rejects(
    publish(work, ["-b", "Signed-off-by: eve-builder <builder@vercel.com>"]),
    (error: unknown) => {
      const { code, stderr } = error as { code: number; stderr: string };
      assert.equal(code, 1);
      assert.match(stderr, /Signed-off-by trailer does not match/u);
      assert.ok(stderr.includes("Signed-off-by: Alice <alice@example.test>"));
      assert.match(stderr, /staged changes are preserved/u);
      return true;
    },
  );

  const requests = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; pathname: string });
  assert.deepEqual(
    requests.map((entry) => `${entry.method} ${entry.pathname}`),
    ["POST /graphql"],
  );
  assert.equal(await git(work, "write-tree"), before.tree);
  assert.equal(await git(work, "rev-parse", "HEAD"), before.head);
  assert.equal(await git(work, "status", "--porcelain"), before.status);
  await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/feature"));
});

for (const trailer of [
  "Signed-off-by: Alice <alice@example.test>",
  "Signed-off-by: Alice <42+alice@users.noreply.github.com>",
  "Signed-off-by: Alice <alice@users.noreply.github.com>",
]) {
  test(`accepts matching DCO trailer (${trailer})`, async () => {
    await writeFile(join(work, "file.txt"), "edited\n");
    await git(work, "add", "file.txt");

    const { stdout } = await publish(work, ["-b", trailer]);

    assert.equal(await git(work, "rev-parse", "HEAD"), stdout.trim());
  });
}

test("handles private viewer email without false positives while rejecting sandbox mismatch", async () => {
  const privateViewer = JSON.stringify({
    login: "alice",
    name: "Alice",
    email: null,
    databaseId: 42,
  });
  await writeFile(join(work, "file.txt"), "edited\n");
  await git(work, "add", "file.txt");

  await assert.rejects(
    publish(work, ["-b", "Signed-off-by: eve-builder <builder@vercel.com>"], {
      FAKE_VIEWER: privateViewer,
    }),
    (error: unknown) => {
      const { code, stderr } = error as { code: number; stderr: string };
      assert.equal(code, 1);
      assert.ok(stderr.includes("Signed-off-by: Alice <42+alice@users.noreply.github.com>"));
      return true;
    },
  );

  const { stdout } = await publish(work, ["-b", "Signed-off-by: Alice <private@company.com>"], {
    FAKE_VIEWER: privateViewer,
  });
  assert.equal(await git(work, "rev-parse", "HEAD"), stdout.trim());
});

test("rejects wrong name with public email and wrong noreply, accepts matching name with secondary email", async () => {
  await writeFile(join(work, "file.txt"), "edited\n");
  await git(work, "add", "file.txt");

  await assert.rejects(
    publish(work, ["-b", "Signed-off-by: Wrong <alice@example.test>"]),
    (error: unknown) => {
      const { code, stderr } = error as { code: number; stderr: string };
      assert.equal(code, 1);
      assert.match(stderr, /Signed-off-by trailer does not match/u);
      return true;
    },
  );

  await assert.rejects(
    publish(work, ["-b", "Signed-off-by: Alice <999+other@users.noreply.github.com>"]),
    (error: unknown) => {
      const { code, stderr } = error as { code: number; stderr: string };
      assert.equal(code, 1);
      assert.match(stderr, /Signed-off-by trailer does not match/u);
      return true;
    },
  );

  const { stdout } = await publish(work, ["-b", "Signed-off-by: Alice <secondary@example.test>"]);
  assert.equal(await git(work, "rev-parse", "HEAD"), stdout.trim());
});

test("rejects mismatched Signed-off-by followed by prose to match DCO whole-message parsing", async () => {
  await writeFile(join(work, "file.txt"), "edited\n");
  await git(work, "add", "file.txt");

  const body = "Example:\n\nSigned-off-by: eve-builder <builder@vercel.com>\n\nMore prose here.";
  await assert.rejects(publish(work, ["-b", body]), (error: unknown) => {
    const { code, stderr } = error as { code: number; stderr: string };
    assert.equal(code, 1);
    assert.match(stderr, /Signed-off-by trailer does not match/u);
    return true;
  });

  await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/feature"));
});

test("rejects mismatched Signed-off-by trailer after a --- separator", async () => {
  await writeFile(join(work, "file.txt"), "edited\n");
  await git(work, "add", "file.txt");

  const body = "Details\n---\nMore\n\nSigned-off-by: Wrong <bad@example.test>";
  await assert.rejects(publish(work, ["-b", body]), (error: unknown) => {
    const { code, stderr } = error as { code: number; stderr: string };
    assert.equal(code, 1);
    assert.match(stderr, /Signed-off-by trailer does not match/u);
    return true;
  });

  await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/feature"));
});

test("preserves DCO whitespace matching rules across single and multiple sign-offs", async () => {
  await writeFile(join(work, "file.txt"), "edited\n");
  await git(work, "add", "file.txt");

  await assert.rejects(
    publish(work, ["-b", "Signed-off-by:  Alice <alice@example.test>"]),
    (error: unknown) => {
      const { code, stderr } = error as { code: number; stderr: string };
      assert.equal(code, 1);
      assert.match(stderr, /Signed-off-by trailer does not match/u);
      return true;
    },
  );

  await assert.rejects(
    publish(work, [
      "-b",
      "Signed-off-by: Wrong <bad@example.test>\nSigned-off-by: Alice<alice@example.test>",
    ]),
    (error: unknown) => {
      const { code, stderr } = error as { code: number; stderr: string };
      assert.equal(code, 1);
      assert.match(stderr, /Signed-off-by trailer does not match/u);
      return true;
    },
  );

  const { stdout } = await publish(work, [
    "-b",
    "Signed-off-by: Wrong <bad@example.test>\nSigned-off-by: Alice <alice@example.test>",
  ]);
  assert.equal(await git(work, "rev-parse", "HEAD"), stdout.trim());
});

test("fails closed before writes when viewer identity lookup errors", async () => {
  await writeFile(join(work, "file.txt"), "edited\n");
  await git(work, "add", "file.txt");
  const before = {
    tree: await git(work, "write-tree"),
    head: await git(work, "rev-parse", "HEAD"),
  };

  await assert.rejects(
    publish(work, ["-b", "Signed-off-by: Alice <alice@example.test>"], {
      FAKE_VIEWER_ERROR: "transient failure",
    }),
    (error: unknown) => {
      const { code, stderr } = error as { code: number; stderr: string };
      assert.equal(code, 1);
      assert.match(stderr, /GitHub viewer identity lookup failed/u);
      assert.match(stderr, /retry gh-signed-commit/u);
      assert.match(stderr, /staged changes are preserved/u);
      return true;
    },
  );

  assert.equal(await git(work, "write-tree"), before.tree);
  assert.equal(await git(work, "rev-parse", "HEAD"), before.head);
  await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/feature"));
});

test("skips DCO sign-off mismatch rejection for GitHub App bot viewers while still rejecting humans", async () => {
  const botViewer = JSON.stringify({
    login: "roboeve[bot]",
    name: null,
    email: "",
    databaseId: 311457182,
  });
  const mismatch = "Signed-off-by: eve-builder <builder@vercel.com>";
  await writeFile(join(work, "file.txt"), "edited\n");
  await git(work, "add", "file.txt");

  await assert.rejects(publish(work, ["-b", mismatch]), (error: unknown) => {
    const { code, stderr } = error as { code: number; stderr: string };
    assert.equal(code, 1);
    assert.match(stderr, /Signed-off-by trailer does not match/u);
    return true;
  });

  const { stdout } = await publish(work, ["-b", mismatch], {
    FAKE_VIEWER: botViewer,
  });
  assert.equal(await git(work, "rev-parse", "HEAD"), stdout.trim());
});
