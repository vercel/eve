import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { emptySessionView, foldEvents } from "eve/events";

import { ContextContainer, contextStorage } from "../../../eve/dist/src/context/container.js";
import guidanceHook from "../../extension/hooks/repository-guidance.ts";
import guidanceInstructions from "../../extension/instructions/repository-guidance.ts";
import {
  readRepositoryGuidance,
  resolveClonedRoot,
} from "../../extension/lib/repository-guidance.ts";

const execFileAsync = promisify(execFile);

function localSandbox(workspaceRoot: string) {
  return {
    resolvePath: (path: string) => (path ? join(workspaceRoot, path) : workspaceRoot),
    async run({ command }: { command: string }) {
      try {
        const { stdout, stderr } = await execFileAsync("bash", ["-c", command]);
        return { exitCode: 0, stdout, stderr };
      } catch (error) {
        const err = error as { code?: number; stdout?: string; stderr?: string };
        return {
          exitCode: typeof err.code === "number" ? err.code : 1,
          stdout: err.stdout ?? "",
          stderr: err.stderr ?? "",
        };
      }
    },
  };
}

async function initGitRepo(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execFileAsync("git", ["init", "-q", dir]);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content);
  }
  await execFileAsync("git", ["-C", dir, "add", "."]);
  await execFileAsync("git", [
    "-C",
    dir,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
}

test("readRepositoryGuidance loads AGENTS.md (falling back to CLAUDE.md) and REVIEW.md from a cloned repo", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eve-git-guidance-")));
  try {
    const sandbox = localSandbox(root);

    const repoA = join(root, "repo-a");
    await initGitRepo(repoA, {
      "AGENTS.md": "Use single source of truth.\n",
      "CLAUDE.md": "Fallback should not load.\n",
      "REVIEW.md": "Check single source of truth.\n",
    });
    assert.equal(await resolveClonedRoot(sandbox, { directory: "repo-a" }), repoA);
    assert.deepEqual(await readRepositoryGuidance(sandbox, repoA), [
      { path: join(repoA, "AGENTS.md"), content: "Use single source of truth.\n" },
      { path: join(repoA, "REVIEW.md"), content: "Check single source of truth.\n" },
    ]);

    const repoB = join(root, "repo-b");
    await initGitRepo(repoB, {
      "AGENTS.md": "",
      "CLAUDE.md": "Claude fallback.\n",
    });
    assert.deepEqual(await readRepositoryGuidance(sandbox, repoB), [
      { path: join(repoB, "CLAUDE.md"), content: "Claude fallback.\n" },
    ]);

    const repoLarge = join(root, "repo-large");
    await initGitRepo(repoLarge, {
      "AGENTS.md": "x".repeat(70_000),
    });
    const largeFiles = await readRepositoryGuidance(sandbox, repoLarge);
    assert.equal(largeFiles.length, 1);
    assert.equal(
      largeFiles[0]!.content,
      `${"x".repeat(64_000)}\n\n[truncated: read ${join(repoLarge, "AGENTS.md")} for the rest]`,
    );

    const nonGit = join(root, "plain-dir");
    await mkdir(nonGit);
    await writeFile(join(nonGit, "AGENTS.md"), "Not a git repo.\n");
    assert.equal(await resolveClonedRoot(sandbox, { directory: "plain-dir" }), null);
    assert.equal(await resolveClonedRoot(sandbox, { directory: "/etc" }), null);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("sparse clone checks out root AGENTS.md and REVIEW.md for automatic loading", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eve-git-sparse-")));
  try {
    const upstream = join(root, "upstream");
    const workspace = join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    await initGitRepo(upstream, {
      "AGENTS.md": "Root agent rules.\n",
      "REVIEW.md": "Root review rules.\n",
      "packages/sub/AGENTS.md": "Subpackage rules.\n",
    });
    const cloneDir = join(workspace, "cloned");
    await execFileAsync("git", [
      "clone",
      "--depth=1",
      "--single-branch",
      "--sparse",
      `file://${upstream}`,
      cloneDir,
    ]);
    const sandbox = localSandbox(workspace);
    assert.equal(await resolveClonedRoot(sandbox, { directory: "cloned" }), cloneDir);
    assert.deepEqual(await readRepositoryGuidance(sandbox, cloneDir), [
      { path: join(cloneDir, "AGENTS.md"), content: "Root agent rules.\n" },
      { path: join(cloneDir, "REVIEW.md"), content: "Root review rules.\n" },
    ]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("hook and dynamic instruction stay silent before clone, then inject and memoize guidance after clone", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eve-git-flow-")));
  try {
    const repo = join(root, "eve");
    await initGitRepo(repo, {
      "AGENTS.md": "Single source of truth.\n",
      "REVIEW.md": "Flag duplicate tool lists.\n",
    });

    let sandboxCalls = 0;
    const baseSandbox = localSandbox(root);
    const sandbox = {
      resolvePath: baseSandbox.resolvePath,
      async run(input: { command: string }) {
        sandboxCalls += 1;
        return await baseSandbox.run(input);
      },
    };
    const memoStore = new Map<string, unknown>();
    const memo = async <T>(key: unknown, fn: () => T | Promise<T>): Promise<T> => {
      const k = JSON.stringify(key);
      if (memoStore.has(k)) return memoStore.get(k) as T;
      const value = await fn();
      memoStore.set(k, value);
      return value;
    };
    const runDynamic = (definition: unknown) =>
      (definition as Record<symbol, (ctx: unknown) => Promise<unknown>>)[
        Symbol.for("eve.dynamic")
      ]!;
    const evaluateInstructions = runDynamic(guidanceInstructions);
    const onSettled = guidanceHook.events["call.settled"]!;

    await contextStorage.run(new ContextContainer(), async () => {
      const dynamicCtx = {
        abortSignal: new AbortController().signal,
        channel: { kind: "http", metadata: {} },
        getSandbox: async () => sandbox,
        memo,
        session: { auth: { current: null, initiator: null }, id: "flow-1" },
        turn: { id: "turn-1", sequence: 0 },
      };

      assert.equal(await evaluateInstructions(dynamicCtx), null);
      assert.equal(sandboxCalls, 0);

      const nonCloneView = foldEvents(emptySessionView(), [
        {
          data: {
            callId: "call-view",
            capability: { kind: "tool", name: "git__gh" },
            input: { command: "gh pr view 1 --repo vercel/eve", description: "View PR" },
            owner: { kind: "turn", turnId: "turn-1" },
          },
          meta: { at: new Date().toISOString(), position: { index: 0, line: 1 } },
          type: "call.requested",
        },
        {
          data: {
            callId: "call-view",
            outcome: "completed",
            output: { exitCode: 0, stderr: "", stdout: "ok", truncated: false },
          },
          meta: { at: new Date().toISOString(), position: { index: 0, line: 2 } },
          type: "call.settled",
        },
      ] as never);
      await onSettled(
        { data: { callId: "call-view" } } as never,
        { ...dynamicCtx, view: nonCloneView } as never,
      );
      assert.equal(sandboxCalls, 0);
      assert.equal(await evaluateInstructions(dynamicCtx), null);

      const cloneView = foldEvents(nonCloneView, [
        {
          data: {
            callId: "call-clone",
            capability: { kind: "tool", name: "git__gh" },
            input: {
              command: "gh repo clone vercel/eve -- --depth=1 --single-branch",
              description: "Clone vercel/eve",
            },
            owner: { kind: "turn", turnId: "turn-1" },
          },
          meta: { at: new Date().toISOString(), position: { index: 0, line: 3 } },
          type: "call.requested",
        },
        {
          data: {
            callId: "call-clone",
            outcome: "completed",
            output: {
              exitCode: 0,
              stderr: "Cloning into 'eve'...\n",
              stdout: "",
              truncated: false,
            },
          },
          meta: { at: new Date().toISOString(), position: { index: 0, line: 4 } },
          type: "call.settled",
        },
      ] as never);
      await onSettled(
        { data: { callId: "call-clone" } } as never,
        { ...dynamicCtx, view: cloneView } as never,
      );

      const first = (await evaluateInstructions(dynamicCtx)) as {
        content: string;
        role?: string;
      } | null;
      assert.ok(first !== null);
      assert.equal(first.role, "user");
      assert.match(first.content, /<project_instructions path="[^"]*\/eve\/AGENTS\.md">/u);
      assert.match(first.content, /Single source of truth\./u);
      assert.match(first.content, /<project_instructions path="[^"]*\/eve\/REVIEW\.md">/u);
      assert.match(first.content, /Flag duplicate tool lists\./u);

      const callsAfterFirst = sandboxCalls;
      const second = await evaluateInstructions(dynamicCtx);
      assert.deepEqual(second, first);
      assert.equal(sandboxCalls, callsAfterFirst);
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
