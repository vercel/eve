import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_WORKER_FAILURE_SUMMARY, summarizeWorkerFailure } from "./worker-failure.ts";

const EVE_BUILD_CRASH = [
  "file:///vercel/eve-bench/src/sandbox-worker.ts:56",
  '  if (status.state === "failed") throw new Error(status.error ?? `Job ${job} failed`);',
  "                                  ^",
  "",
  "Error: Command failed: /vercel/eve-bench/.generated/agent/node_modules/.bin/eve build",
  'Expected sandbox "sandbox.ts" to default-export defineSandbox().',
  "    at genericNodeError (node:internal/errors:983:15)",
  "    at wrappedFn (node:internal/errors:537:14)",
  "    at ChildProcess.exithandler (node:child_process:414:12)",
  "",
  "Node.js v24.19.0",
  "",
].join("\n");

test("keeps the thrown command failure and its cause, dropping excerpt, frames, and trailer", () => {
  const summary = summarizeWorkerFailure(EVE_BUILD_CRASH);
  assert.equal(
    summary,
    'eve build failed: Expected sandbox "sandbox.ts" to default-export defineSandbox().',
  );
  assert.ok(summary.length <= 120);
  assert.doesNotMatch(summary, /sandbox-worker\.ts|\bat\b genericNodeError|Node\.js v/u);
});

test("a plain thrown error keeps its message and continuation lines", () => {
  const stderr = [
    "file:///vercel/eve-bench/src/sandbox-worker.ts:20",
    "throw new Error(x);",
    "^",
    "",
    "Error: Job ci-1-1-eve failed",
    "harness eve: agent exited 2",
    "    at file:///vercel/eve-bench/src/sandbox-worker.ts:56:41",
    "Node.js v24.19.0",
  ].join("\n");
  assert.equal(summarizeWorkerFailure(stderr), "Job ci-1-1-eve failed harness eve: agent exited 2");
});

test("typed errors and error codes are recognised", () => {
  assert.equal(
    summarizeWorkerFailure("TypeError: x is not a function\n    at f (a.js:1:1)"),
    "x is not a function",
  );
  assert.equal(
    summarizeWorkerFailure(
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'eve'\n    at f (a.js:1:1)",
    ),
    "Cannot find package 'eve'",
  );
});

test("stderr without a thrown error keeps its meaningful tail", () => {
  const stderr =
    "\u001B[31meve-bench: preparing agent\u001B[0m\nnpm ERR! code E401\nnpm ERR! Unable to authenticate\n";
  assert.equal(
    summarizeWorkerFailure(stderr),
    "eve-bench: preparing agent npm ERR! code E401 npm ERR! Unable to authenticate",
  );
  assert.equal(summarizeWorkerFailure("   \n"), "");
});

test("summaries are capped", () => {
  const summary = summarizeWorkerFailure(`Error: ${"x".repeat(2 * MAX_WORKER_FAILURE_SUMMARY)}`);
  assert.equal(summary.length, MAX_WORKER_FAILURE_SUMMARY + 1);
  assert.ok(summary.endsWith("…"));
});
