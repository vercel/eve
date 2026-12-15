import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { classifyTitle, parseSummary } from "./changeset-format.mjs";
import formatter from "../.changeset/changelog.mjs";

test("changeset summaries keep their details after one opening sentence", () => {
  assert.deepEqual(
    parseSummary(
      "Clarify the setup.\n\nUpgrade @ai-sdk/provider and visit https://example.com/@user/page.\n\nThanks @Alice and @Bob for `@vercel/blob` and @ai-sdk/provider.",
      "doc",
    ),
    {
      summary: "Clarify the setup.",
      details:
        "Upgrade @ai-sdk/provider and visit https://example.com/@user/page.\n\nThanks @Alice and @Bob for `@vercel/blob` and @ai-sdk/provider.",
    },
  );
  for (const text of ["Missing punctuation", "First sentence. Second sentence."]) {
    assert.throws(() => parseSummary(text, "bad"), /Changeset bad:/u);
  }
  for (const [title, category] of [
    ["feat(eve): Add a tool", "feature"],
    ["fix: Repair a tool", "bugfix"],
    ["[7/7] fix(eve): Repair a tool", "bugfix"],
    ["perf(eve): Speed up a tool", "feature"],
    ["docs(feature): Add a guide", "feature"],
    ["docs(bugfix): Correct a guide", "bugfix"],
    ["chore: Update tooling", "internal"],
    ["ci(eve): Run smoke checks", "internal"],
  ]) {
    assert.equal(classifyTitle(title), category);
  }
  assert.throws(() => classifyTitle("docs: Update the guide"), /Invalid release subject/u);
});

test("PR title validation ignores changesets added to the base after the event", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-title-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  await mkdir(join(root, ".changeset"));
  await copyFile(
    "scripts/check-release-pr-title.mjs",
    join(root, "scripts/check-release-pr-title.mjs"),
  );
  await copyFile("scripts/changeset-format.mjs", join(root, "scripts/changeset-format.mjs"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
  git("init", "-q");
  git("config", "user.name", "Test Author");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  await writeFile(join(root, "initial.txt"), "initial\n");
  git("add", "initial.txt");
  git("commit", "-qm", "Initial fixture");
  const staleBase = git("rev-parse", "HEAD");
  const baseBranch = git("branch", "--show-current");
  git("checkout", "-qb", "topic");
  await writeFile(join(root, "work.txt"), "unrelated change\n");
  git("add", "work.txt");
  git("commit", "-qm", "Update tooling");
  git("checkout", "-q", baseBranch);
  await writeFile(join(root, ".changeset/base.md"), '---\n"eve": patch\n---\n\nBase change.\n');
  git("add", ".changeset/base.md");
  git("commit", "-qm", "Update base");
  git("merge", "--no-ff", "--no-edit", "topic");
  execFileSync(process.execPath, ["scripts/check-release-pr-title.mjs"], {
    cwd: root,
    stdio: "pipe",
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "pull_request",
      PR_BASE_SHA: staleBase,
      PR_TITLE: "Update tooling",
    },
  });
});

test("the Changesets formatter produces readable Markdown without encoded metadata", async (t) => {
  const originalCwd = process.cwd();
  const root = await mkdtemp(join(tmpdir(), "eve-formatter-test-"));
  t.after(async () => {
    process.chdir(originalCwd);
    await rm(root, { recursive: true, force: true });
  });
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
  git("init", "-q");
  git("config", "user.name", "Test Author");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  await writeFile(join(root, "change.txt"), "change\n");
  git("add", "change.txt");
  git("commit", "-qm", "fix: Add a tool");
  const commit = git("rev-parse", "HEAD");
  process.chdir(root);
  const oldToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "fixture";
  t.after(() => {
    if (oldToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = oldToken;
  });
  let pulls = [
    {
      number: 10,
      title: "Edited title without a category",
      user: { login: "Alice" },
      merged_at: "2026-01-01",
      base: { ref: "topic-branch" },
      merge_commit_sha: commit,
    },
  ];
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(pulls)));
  const line = await formatter.getReleaseLine({ id: "example", summary: "Add a tool.", commit });
  assert.equal(
    line,
    "#### Bug Fixes\n\n- Add a tool. ([#10](https://github.com/vercel/eve/pull/10))",
  );
  git("commit", "--allow-empty", "-qm", "fix: Update a tool");
  const fallbackCommit = git("rev-parse", "HEAD");
  pulls = [
    { number: 11, user: { login: "Bob" }, merged_at: "2026-01-01", merge_commit_sha: commit },
  ];
  const fallback = await formatter.getReleaseLine({
    id: "fallback",
    summary: "Update a tool.",
    commit: fallbackCommit,
  });
  assert.match(fallback, /- Update a tool\. \(\[#11\]/u);
  git("commit", "--allow-empty", "-qm", "fix: Repair a tool");
  const ambiguousCommit = git("rev-parse", "HEAD");
  pulls.push({
    number: 12,
    user: { login: "Carol" },
    merged_at: "2026-01-01",
    merge_commit_sha: fallbackCommit,
  });
  await assert.rejects(
    formatter.getReleaseLine({
      id: "ambiguous",
      summary: "Repair a tool.",
      commit: ambiguousCommit,
    }),
    /expected one merged pull request.*found 2/u,
  );
});

// A workspace with eve and @vercel/agent-runs released and tagged at 1.0.0.
async function createReleaseFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "eve-release-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = (path, data) => writeFile(join(root, path), data);
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
  await mkdir(join(root, ".changeset"));
  await mkdir(join(root, "scripts"));
  await mkdir(join(root, "packages/eve"), { recursive: true });
  await mkdir(join(root, "packages/agent-runs"), { recursive: true });
  await symlink(resolve("node_modules"), join(root, "node_modules"), "dir");
  for (const path of [
    ".changeset/config.json",
    ".changeset/changelog.mjs",
    "scripts/changeset-format.mjs",
    "scripts/changeset-github.mjs",
    "scripts/check-release-pr-title.mjs",
    "scripts/version-packages.mjs",
  ]) {
    await copyFile(path, join(root, path));
  }
  await write(
    "package.json",
    JSON.stringify({
      name: "release-fixture",
      private: true,
      type: "module",
      packageManager: "pnpm@12.29.0",
    }),
  );
  // The fixture borrows the repository's node_modules through a symlink. Without
  // this, pnpm's pre-run install in the fixture prunes that shared tree.
  await write("pnpm-workspace.yaml", "verifyDepsBeforeRun: false\npackages:\n  - packages/*\n");
  await write("packages/eve/package.json", JSON.stringify({ name: "eve", version: "1.0.0" }));
  await write("packages/eve/CHANGELOG.md", "# eve\n\n## 1.0.0\n\nOld release.\n");
  await write(
    "packages/agent-runs/package.json",
    JSON.stringify({ name: "@vercel/agent-runs", version: "1.0.0" }),
  );
  await write(
    "packages/agent-runs/CHANGELOG.md",
    "# @vercel/agent-runs\n\n## 1.0.0\n\nOld release.\n",
  );
  git("init", "-q");
  git("config", "user.name", "Test Author");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  git("add", ".");
  git("commit", "-qm", "Initial fixture");
  git("tag", "eve@1.0.0");
  git("tag", "@vercel/agent-runs@1.0.0");
  return { root, write, git };
}

// Answers each commit's pull-request lookup with the number mapped to it.
async function mockGitHubPulls(root, numbers) {
  const path = join(root, "mock-github.mjs");
  await writeFile(
    path,
    `const numbers = ${JSON.stringify(numbers)};
    globalThis.fetch = async (url) => {
      const commit = url.split("/").at(-2);
      return new Response(JSON.stringify([{number: numbers[commit] ?? 99, user: {login: "Author"}, merged_at: "2026-01-01", base: {ref: "main"}, merge_commit_sha: commit}]), {status: 200});
    };`,
  );
  return { ...process.env, GITHUB_TOKEN: "fixture", NODE_OPTIONS: `--import=${path}` };
}

test("version-packages assembles changesets across bump types and preserves old releases", async (t) => {
  const { root, write, git } = await createReleaseFixture(t);
  const base = git("rev-parse", "HEAD");
  execFileSync(process.execPath, ["scripts/check-release-pr-title.mjs"], {
    cwd: root,
    stdio: "pipe",
    env: { ...process.env, GITHUB_EVENT_NAME: "", PR_BASE_SHA: base, PR_TITLE: "No changeset" },
  });
  await write(
    ".changeset/a.md",
    '---\n"eve": minor\n---\n\nAdd a new tool.\n\nMigrate old callers to the new tool.\n\nThanks @Alice.\n',
  );
  await write(
    ".changeset/d.md",
    '---\n"eve": patch\n"@vercel/agent-runs": patch\n---\n\nImprove the new tool.\n\n- Faster startup.\n- Lower memory use.\n',
  );
  git("add", ".changeset/a.md", ".changeset/d.md");
  git("commit", "-qm", "feat: Add a tool");
  const first = git("rev-parse", "HEAD");
  await write(
    ".changeset/b.md",
    '---\n"eve": patch\n---\n\nCorrect the setup guide.\n\nThe guide now lists the required token.\n',
  );
  await write(".changeset/c.md", '---\n"eve": patch\n---\n\nUpdate the release tooling.\n');
  git("add", ".changeset/b.md");
  git("commit", "-qm", "docs(bugfix): Correct the guide");
  const second = git("rev-parse", "HEAD");
  git("add", ".changeset/c.md");
  git("commit", "-qm", "chore: Update tooling");
  await write(".changeset/e.md", '---\n"eve": patch\n---\n\nKeep the legacy change visible.\n');
  git("add", ".changeset/e.md");
  git("commit", "-qm", "Legacy change");
  await write(".changeset/f.md", '---\n"eve": major\n---\n\nRemove the legacy helper.\n');
  git("add", ".changeset/f.md");
  git("commit", "-qm", "refactor!: Remove the legacy helper");
  await write(
    "mock-github.mjs",
    `globalThis.fetch = async (url) => {
      const commit = url.split("/").at(-2);
      const pull = {number: commit === ${JSON.stringify(first)} ? 10 : commit === ${JSON.stringify(second)} ? 11 : 12, title: "Edited title", user: {login: "Author"}, merged_at: "2026-01-01", base: {ref: commit === ${JSON.stringify(second)} ? "topic-branch" : "main"}, merge_commit_sha: commit};
      const other = {number: 99, user: {login: "Other"}, merged_at: "2026-01-02", base: {ref: "main"}, merge_commit_sha: "another-commit"};
      return new Response(JSON.stringify(commit === ${JSON.stringify(second)} ? [other, pull] : [pull]), {status: 200});
    };`,
  );
  assert.throws(() =>
    execFileSync(process.execPath, ["scripts/check-release-pr-title.mjs"], {
      cwd: root,
      stdio: "pipe",
      env: { ...process.env, GITHUB_EVENT_NAME: "", PR_BASE_SHA: base, PR_TITLE: "Update docs" },
    }),
  );
  execFileSync(process.execPath, ["scripts/check-release-pr-title.mjs"], {
    cwd: root,
    stdio: "pipe",
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "",
      PR_BASE_SHA: base,
      PR_TITLE: "docs(bugfix): Update docs",
    },
  });
  const envWithoutToken = { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "" };
  assert.throws(() =>
    execFileSync(process.execPath, ["scripts/version-packages.mjs"], {
      cwd: root,
      stdio: "pipe",
      env: envWithoutToken,
    }),
  );
  assert.equal(
    JSON.parse(await readFile(join(root, "packages/eve/package.json"), "utf8")).version,
    "1.0.0",
  );
  assert.match(await readFile(join(root, ".changeset/a.md"), "utf8"), /Add a new tool\./u);
  execFileSync(process.execPath, ["scripts/version-packages.mjs"], {
    cwd: root,
    stdio: "pipe",
    env: {
      ...process.env,
      GITHUB_TOKEN: "fixture",
      NODE_OPTIONS: `--import=${join(root, "mock-github.mjs")}`,
    },
  });
  const changelog = await readFile(join(root, "packages/eve/CHANGELOG.md"), "utf8");
  const date = String.raw`\d{4}-\d\d-\d\d`;
  const pull = (number) =>
    String.raw`\(\[#${number}\]\(https://github\.com/vercel/eve/pull/${number}\)\)`;
  assert.match(
    changelog,
    new RegExp(
      [
        String.raw`## 2\.0\.0`,
        String.raw`Released ${date} · \[Compare with 1\.0\.0\]\(https://github\.com/vercel/eve/compare/eve%401\.0\.0\.\.\.eve%402\.0\.0\)`,
        String.raw`### Breaking Changes`,
        String.raw`- Remove the legacy helper\. ${pull(12)}`,
        String.raw`### Features`,
        String.raw`- Add a new tool\.
  Migrate old callers to the new tool\.
  Thanks @Alice\. ${pull(10)}
- Improve the new tool\. ${pull(10)}`,
        String.raw`  - Faster startup\.
  - Lower memory use\.`,
        String.raw`### Bug Fixes`,
        String.raw`- Correct the setup guide\.
  The guide now lists the required token\. ${pull(11)}`,
        String.raw`## 1\.0\.0`,
      ].join("\n\n"),
      "u",
    ),
  );
  const agentRunsChangelog = await readFile(join(root, "packages/agent-runs/CHANGELOG.md"), "utf8");
  assert.match(
    agentRunsChangelog,
    new RegExp(
      [
        String.raw`## 1\.0\.1`,
        String.raw`Released ${date} · \[Compare with 1\.0\.0\]\(https://github\.com/vercel/eve/compare/%40vercel%2Fagent-runs%401\.0\.0\.\.\.%40vercel%2Fagent-runs%401\.0\.1\)`,
        String.raw`### Features`,
        String.raw`- Improve the new tool\. ${pull(10)}`,
        String.raw`  - Faster startup\.
  - Lower memory use\.`,
      ].join("\n\n"),
      "u",
    ),
  );
  assert.doesNotMatch(changelog, /Keep the legacy change visible/u);
  assert.doesNotMatch(changelog, /Update the release tooling|eve-changeset:/u);
  assert.match(changelog, /## 1\.0\.0\n\nOld release\./u);
  await write(
    "packages/eve/CHANGELOG.md",
    "# eve\n\n## 2.0.0\n\n### Major Changes\n\n#### Bug Fixes\n\n- Recover the release. ([#10](https://github.com/vercel/eve/pull/10))\n\n## 1.0.1\n\nNever published.\n\n## 1.0.0\n\nOld release.\n",
  );
  execFileSync(process.execPath, ["scripts/version-packages.mjs"], {
    cwd: root,
    stdio: "pipe",
    env: envWithoutToken,
  });
  assert.match(
    await readFile(join(root, "packages/eve/CHANGELOG.md"), "utf8"),
    new RegExp(
      String.raw`## 2\.0\.0\n\nReleased ${date} · \[Compare with 1\.0\.0\]\(https://github\.com/vercel/eve/compare/eve%401\.0\.0\.\.\.eve%402\.0\.0\)\n\n### Bug Fixes\n\n- Recover the release\.`,
      "u",
    ),
  );
  git("tag", "-d", "@vercel/agent-runs@1.0.0");
  await write(
    "packages/agent-runs/CHANGELOG.md",
    "# @vercel/agent-runs\n\n## 1.0.1\n\n### Patch Changes\n\n#### Features\n\n- Recover a release. ([#10](https://github.com/vercel/eve/pull/10))\n",
  );
  execFileSync(process.execPath, ["scripts/version-packages.mjs"], {
    cwd: root,
    stdio: "pipe",
    env: envWithoutToken,
  });
  assert.match(
    await readFile(join(root, "packages/agent-runs/CHANGELOG.md"), "utf8"),
    /· \[View commits\]\(https:\/\/github\.com\/vercel\/eve\/commits\/%40vercel%2Fagent-runs%401\.0\.1\)/u,
  );
});

for (const mode of ["stable", "rc"]) {
  test(`version-packages releases desktop independently without eve compatibility noise (${mode})`, async (t) => {
    const { root, write, git } = await createReleaseFixture(t);
    const desktop = JSON.parse(await readFile("packages/eve-agent-desktop/package.json", "utf8"));
    // Pin the unreleased version: release PRs bump the real manifest and would shift the expected result.
    const desktopManifest = JSON.stringify({
      name: desktop.name,
      version: "0.0.0",
      peerDependencies: desktop.peerDependencies,
      devDependencies: { eve: desktop.devDependencies.eve },
    });
    // Inline, not read from .changeset/: a release consumes and deletes the pending file.
    const pending =
      '---\n"@eve/agent-desktop": minor\n---\n\nAdd the experimental `@eve/agent-desktop` extension.\n';
    await mkdir(join(root, "packages/desktop"));
    await write("packages/desktop/package.json", desktopManifest);
    await write(".changeset/desktop.md", pending);
    if (mode === "rc") {
      await write(".changeset/pre.json", '{ "mode": "pre", "tag": "rc" }\n');
      await write(
        "packages/eve/package.json",
        JSON.stringify({ name: "eve", version: "1.0.0-rc.1" }),
      );
      git("tag", "eve@1.0.0-rc.1");
    }
    git("add", ".");
    git("commit", "-qm", "feat: Add desktop tools");
    const desktopCommit = git("rev-parse", "HEAD");
    const release = async (numbers) =>
      execFileSync(process.execPath, ["scripts/version-packages.mjs"], {
        cwd: root,
        stdio: "pipe",
        env: await mockGitHubPulls(root, numbers),
      });
    await release({ [desktopCommit]: 10 });
    const releasedManifest = await readFile(join(root, "packages/desktop/package.json"), "utf8");
    const releasedNotes = await readFile(join(root, "packages/desktop/CHANGELOG.md"), "utf8");
    assert.equal(JSON.parse(releasedManifest).version, mode === "stable" ? "0.1.0" : "0.1.0-rc.0");
    assert.match(releasedNotes, /Add the experimental `@eve\/agent-desktop` extension/u);
    git("add", ".");
    git("commit", "-qm", "chore: Version packages");
    git("tag", `@eve/agent-desktop@${JSON.parse(releasedManifest).version}`);

    await write(".changeset/eve-only.md", '---\n"eve": patch\n---\n\nRepair the main package.\n');
    git("add", ".changeset/eve-only.md");
    git("commit", "-qm", "fix: Repair the main package");
    const eveCommit = git("rev-parse", "HEAD");
    await release({ [desktopCommit]: 10, [eveCommit]: 11 });
    const eve = JSON.parse(await readFile(join(root, "packages/eve/package.json"), "utf8"));
    assert.equal(eve.version, mode === "stable" ? "1.0.1" : "1.0.0-rc.2");
    assert.equal(
      await readFile(join(root, "packages/desktop/package.json"), "utf8"),
      releasedManifest,
    );
    assert.equal(
      await readFile(join(root, "packages/desktop/CHANGELOG.md"), "utf8"),
      releasedNotes,
    );
    const notes = await readFile(join(root, "packages/eve/CHANGELOG.md"), "utf8");
    assert.match(notes, /### Bug Fixes\n\n- Repair the main package\. \(\[#11\]/u);
    assert.doesNotMatch(notes, /### Dependencies|@eve\/agent-desktop|^\s*[-*]\s*$/mu);
  });
}

test("version-packages releases candidates and collects them into the stable release", async (t) => {
  const { root, write, git } = await createReleaseFixture(t);
  const commit = async (path, data, subject) => {
    await write(path, data);
    git("add", path);
    git("commit", "-qm", subject);
    return git("rev-parse", "HEAD");
  };
  const release = async (env) => {
    execFileSync(process.execPath, ["scripts/version-packages.mjs"], {
      cwd: root,
      stdio: "pipe",
      env,
    });
    git("add", "-A");
    git("commit", "-qm", "Version packages");
    const { version } = JSON.parse(await readFile(join(root, "packages/eve/package.json"), "utf8"));
    git("tag", `eve@${version}`);
    const changelog = await readFile(join(root, "packages/eve/CHANGELOG.md"), "utf8");
    return { version, notes: changelog.slice(0, changelog.indexOf("\n## ", 10)) };
  };
  // A private extension fixture whose wildcard peer must survive prerelease versioning.
  const extension = '{"name":"ext","private":true,"peerDependencies":{"eve":"*"}}';
  await mkdir(join(root, "packages/ext"));
  await commit("packages/ext/package.json", extension, "chore: Add an extension");
  await commit(".changeset/pre.json", '{ "mode": "pre", "tag": "rc" }\n', "chore: Enter rc");
  const breaking = await commit(
    ".changeset/a.md",
    '---\n"eve": major\n---\n\nRemove the legacy helper.\n',
    "feat!: Remove the legacy helper",
  );
  const fix = await commit(
    ".changeset/b.md",
    '---\n"eve": patch\n---\n\nRepair the new helper.\n',
    "fix: Repair the new helper",
  );
  const env = await mockGitHubPulls(root, { [breaking]: 10, [fix]: 11 });
  const compare = (from, to) =>
    `[Compare with ${from}](https://github.com/vercel/eve/compare/eve%40${from}...eve%40${to})`;

  const rc0 = await release(env);
  assert.equal(rc0.version, "2.0.0-rc.0");
  assert.equal(await readFile(join(root, "packages/ext/package.json"), "utf8"), extension);
  assert.match(rc0.notes, /### Breaking Changes\n\n- Remove the legacy helper\./u);
  assert.ok(rc0.notes.includes(compare("1.0.0", "2.0.0-rc.0")));

  const feature = await commit(
    ".changeset/c.md",
    '---\n"eve": minor\n---\n\nAdd a helper option.\n',
    "feat: Add a helper option",
  );
  const rc1 = await release(
    await mockGitHubPulls(root, { [breaking]: 10, [fix]: 11, [feature]: 12 }),
  );
  assert.equal(rc1.version, "2.0.0-rc.1");
  assert.ok(rc1.notes.includes(compare("2.0.0-rc.0", "2.0.0-rc.1")));
  assert.doesNotMatch(rc1.notes, /Remove the legacy helper/u);

  await write(".changeset/pre.json", '{ "mode": "exit", "tag": "rc" }\n');
  git("commit", "-qam", "chore: Exit rc");
  const stable = await release(
    await mockGitHubPulls(root, { [breaking]: 10, [fix]: 11, [feature]: 12 }),
  );
  assert.equal(stable.version, "2.0.0");
  assert.ok(stable.notes.includes(compare("1.0.0", "2.0.0")));
  for (const [section, entry] of [
    ["Breaking Changes", "Remove the legacy helper. ([#10]"],
    ["Features", "Add a helper option. ([#12]"],
    ["Bug Fixes", "Repair the new helper. ([#11]"],
  ]) {
    assert.match(stable.notes, new RegExp(`### ${section}\\n\\n- ${RegExp.escape(entry)}`, "u"));
  }
});
