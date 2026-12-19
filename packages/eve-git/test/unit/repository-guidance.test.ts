import assert from "node:assert/strict";
import test from "node:test";

import {
  applyGuidanceByteBudget,
  extractCompletedCloneCandidates,
  extractStderrCloneTargets,
  formatRepositoryGuidance,
  parseCloneTargets,
} from "../../extension/lib/repository-guidance.ts";

test("parseCloneTargets extracts target directories from gh repo clone and git clone commands", () => {
  assert.deepEqual(parseCloneTargets("gh repo clone vercel/eve"), [{ directory: "eve" }]);
  assert.deepEqual(
    parseCloneTargets("gh repo clone vercel/eve /workspace/eve -- --depth=1 --single-branch"),
    [{ directory: "/workspace/eve" }],
  );
  assert.deepEqual(
    parseCloneTargets(
      "gh repo clone vercel/eve -- --depth=1 --single-branch --filter=blob:none --sparse",
    ),
    [{ directory: "eve" }],
  );
  assert.deepEqual(parseCloneTargets("gh repo clone -u upstream vercel/eve custom-dir"), [
    { directory: "custom-dir" },
  ]);
  assert.deepEqual(parseCloneTargets("gh repo clone vercel/eve -- --bare"), []);
  assert.deepEqual(parseCloneTargets("gh repo clone vercel/eve -- --mirror"), []);

  assert.deepEqual(
    parseCloneTargets("git clone --depth=1 --single-branch https://github.com/vercel/eve.git"),
    [{ directory: "eve" }],
  );
  assert.deepEqual(
    parseCloneTargets(
      "git clone --depth 1 -b main --filter=blob:none --sparse git@github.com:vercel/eve.git ./checkouts/eve",
    ),
    [{ directory: "./checkouts/eve" }],
  );
  assert.deepEqual(
    parseCloneTargets("git -C /workspace/sub clone https://github.com/vercel/eve.git"),
    [{ baseDirectory: "/workspace/sub", directory: "eve" }],
  );
  assert.deepEqual(parseCloneTargets("git clone --bare https://github.com/vercel/eve.git"), []);
  assert.deepEqual(parseCloneTargets("gh pr view 123 --repo vercel/eve"), []);
});

test("parseCloneTargets handles bash shell chains with cd", () => {
  assert.deepEqual(
    parseCloneTargets(
      "mkdir -p /workspace/repos && cd /workspace/repos && git clone --depth=1 https://github.com/vercel/eve.git",
      { shell: true },
    ),
    [{ baseDirectory: "/workspace/repos", directory: "eve" }],
  );
  assert.deepEqual(
    parseCloneTargets("cd sub && gh repo clone vercel/api api-checkout -- --sparse", {
      shell: true,
    }),
    [{ baseDirectory: "sub", directory: "api-checkout" }],
  );
  assert.deepEqual(
    parseCloneTargets("git clone https://github.com/a/b 2>&1 | tail -5", { shell: true }),
    [{ directory: "b" }],
  );
  assert.deepEqual(
    parseCloneTargets("git clone https://github.com/a/b >/dev/null 2>&1", { shell: true }),
    [{ directory: "b" }],
  );
  assert.deepEqual(
    parseCloneTargets("git clone https://github.com/a/b > /dev/null 2>&1", { shell: true }),
    [{ directory: "b" }],
  );
  assert.deepEqual(parseCloneTargets("gh repo clone a/b 2>&1 | tail -2", { shell: true }), [
    { directory: "b" },
  ]);
  assert.deepEqual(
    parseCloneTargets("git clone https://github.com/a/b target-dir &>/tmp/clone.log | cat", {
      shell: true,
    }),
    [{ directory: "target-dir" }],
  );
});

test("extractStderrCloneTargets parses git clone stderr lines", () => {
  assert.deepEqual(extractStderrCloneTargets("Cloning into '/workspace/eve'...\n"), [
    { directory: "/workspace/eve" },
  ]);
  assert.deepEqual(extractStderrCloneTargets("Cloning into 'my-repo'...\nDone.\n"), [
    { directory: "my-repo" },
  ]);
  assert.deepEqual(extractStderrCloneTargets("already up to date\n"), []);
});

test("extractCompletedCloneCandidates filters by tool name, status, exitCode, and workingDirectory", () => {
  assert.deepEqual(
    extractCompletedCloneCandidates({
      kind: "tool",
      name: "git__gh",
      state: "completed",
      input: {
        command: "gh repo clone vercel/eve -- --depth=1",
        workingDirectory: "repos",
      },
      output: { exitCode: 0, stdout: "", stderr: "Cloning into 'eve'...\n", truncated: false },
    }),
    [{ baseDirectory: "repos", directory: "eve" }],
  );

  assert.deepEqual(
    extractCompletedCloneCandidates({
      kind: "tool",
      name: "bash",
      state: "completed",
      input: { command: "git clone https://github.com/vercel/eve.git" },
      output: {
        status: "completed",
        exitCode: 0,
        stdout: "",
        stderr: "Cloning into 'eve'...\n",
        truncated: false,
      },
    }),
    [{ directory: "eve" }],
  );

  assert.deepEqual(
    extractCompletedCloneCandidates({
      kind: "tool",
      name: "git__gh",
      state: "completed",
      input: { command: "gh repo clone vercel/eve" },
      output: { exitCode: 1, stdout: "", stderr: "fatal: failed", truncated: false },
    }),
    [],
  );

  assert.deepEqual(
    extractCompletedCloneCandidates({
      kind: "tool",
      name: "bash",
      state: "completed",
      input: { command: "git clone https://github.com/vercel/eve.git" },
      output: { status: "running", exitCode: 0, stdout: "", stderr: "", truncated: false },
    }),
    [],
  );

  assert.deepEqual(
    extractCompletedCloneCandidates({
      kind: "tool",
      name: "git__gh",
      state: "completed",
      input: { command: "gh repo clone vercel/eve -- --depth=1" },
      outputRef: { id: "ref-1", bytes: 120_000 },
    }),
    [{ directory: "eve" }],
  );

  assert.deepEqual(
    extractCompletedCloneCandidates({
      kind: "tool",
      name: "read_file",
      state: "completed",
      input: { command: "git clone https://github.com/vercel/eve.git" },
      output: { exitCode: 0, stdout: "", stderr: "" },
    }),
    [],
  );
});

test("formatRepositoryGuidance wraps each file in project_instructions tags", () => {
  assert.equal(
    formatRepositoryGuidance([
      { path: "/workspace/eve/AGENTS.md", content: "Run pnpm test." },
      { path: "/workspace/eve/REVIEW.md", content: "Flag duplicate catalogs." },
    ]),
    [
      "Project-specific instructions and guidelines:",
      '<project_instructions path="/workspace/eve/AGENTS.md">\nRun pnpm test.\n</project_instructions>',
      '<project_instructions path="/workspace/eve/REVIEW.md">\nFlag duplicate catalogs.\n</project_instructions>',
    ].join("\n\n"),
  );
});

test("applyGuidanceByteBudget prioritizes newest roots and truncates or omits older files past the cap", () => {
  const budgeted = applyGuidanceByteBudget(
    [
      [{ path: "/workspace/newest/AGENTS.md", content: "a".repeat(60) }],
      [
        { path: "/workspace/middle/AGENTS.md", content: "b".repeat(80) },
        { path: "/workspace/middle/REVIEW.md", content: "c".repeat(20) },
      ],
      [{ path: "/workspace/oldest/AGENTS.md", content: "d".repeat(20) }],
    ],
    100,
  );
  assert.deepEqual(budgeted, [
    { path: "/workspace/newest/AGENTS.md", content: "a".repeat(60) },
    {
      path: "/workspace/middle/AGENTS.md",
      content: `${"b".repeat(40)}\n\n[truncated: read /workspace/middle/AGENTS.md for the rest]`,
    },
    {
      path: "/workspace/middle/REVIEW.md",
      content: "[omitted: guidance budget reached; read /workspace/middle/REVIEW.md if needed]",
    },
    {
      path: "/workspace/oldest/AGENTS.md",
      content: "[omitted: guidance budget reached; read /workspace/oldest/AGENTS.md if needed]",
    },
  ]);
});
