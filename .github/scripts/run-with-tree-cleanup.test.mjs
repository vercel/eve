import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { killProcessTree, runWithTreeCleanup } from "./run-with-tree-cleanup.mjs";

test("killProcessTree invokes taskkill /PID <pid> /T /F on win32", () => {
  const calls = [];
  killProcessTree(4242, {
    platform: "win32",
    spawnSyncImpl(cmd, args, opts) {
      calls.push({ cmd, args, opts });
    },
  });

  assert.deepEqual(calls, [
    {
      cmd: "taskkill",
      args: ["/PID", "4242", "/T", "/F"],
      opts: { stdio: "ignore" },
    },
  ]);
});

test("killProcessTree signals the process group on posix", () => {
  const kills = [];
  killProcessTree(5151, {
    platform: "linux",
    killImpl(pid, signal) {
      kills.push({ pid, signal });
    },
  });

  assert.deepEqual(kills, [{ pid: -5151, signal: "SIGTERM" }]);
});

test("runWithTreeCleanup resolves with the child exit code on normal completion", async () => {
  const exitCode = await runWithTreeCleanup([process.execPath, "-e", "process.exit(0)"]);
  assert.equal(exitCode, 0);

  const nonZero = await runWithTreeCleanup(["--", process.execPath, "-e", "process.exit(7)"]);
  assert.equal(nonZero, 7);
});

test("runWithTreeCleanup kills the entire process tree on SIGINT/SIGBREAK on win32 and exits 130", async () => {
  const fakeChild = new EventEmitter();
  fakeChild.pid = 9001;
  const fakeProcess = new EventEmitter();
  const spawnSyncCalls = [];

  const runPromise = runWithTreeCleanup(["pnpm", "exec", "turbo", "run", "test:integration"], {
    platform: "win32",
    spawnImpl() {
      return fakeChild;
    },
    spawnSyncImpl(cmd, args, opts) {
      spawnSyncCalls.push({ cmd, args, opts });
    },
    processObj: fakeProcess,
  });

  fakeProcess.emit("SIGBREAK");
  const code = await runPromise;

  assert.equal(code, 130);
  assert.deepEqual(spawnSyncCalls, [
    {
      cmd: "taskkill",
      args: ["/PID", "9001", "/T", "/F"],
      opts: { stdio: "ignore" },
    },
  ]);
  assert.equal(fakeProcess.listenerCount("SIGINT"), 0);
  assert.equal(fakeProcess.listenerCount("SIGBREAK"), 0);
  assert.equal(fakeProcess.listenerCount("SIGTERM"), 0);
});
