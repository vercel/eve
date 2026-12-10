import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { runWithTreeCleanup } from "./run-with-tree-cleanup.mjs";

test("runWithTreeCleanup resolves with the child exit code on normal completion", async () => {
  assert.equal(await runWithTreeCleanup([process.execPath, "-e", "process.exit(0)"]), 0);
  assert.equal(await runWithTreeCleanup([process.execPath, "-e", "process.exit(7)"]), 7);
});

test("runWithTreeCleanup isolates win32 child process group, kills tree with timeout on SIGBREAK, and cleans listeners", async () => {
  const fakeChild = new EventEmitter();
  fakeChild.pid = 9001;
  const fakeProcess = new EventEmitter();
  const spawnCalls = [];
  const spawnSyncCalls = [];

  const runPromise = runWithTreeCleanup(["C:\\pnpm\\pnpm.exe", "exec", "turbo", "run", "test"], {
    platform: "win32",
    spawnImpl(cmd, args, opts) {
      spawnCalls.push({ cmd, args, opts });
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
  assert.deepEqual(spawnCalls, [
    {
      cmd: "C:\\pnpm\\pnpm.exe",
      args: ["exec", "turbo", "run", "test"],
      opts: { stdio: "inherit", detached: true, windowsHide: true },
    },
  ]);
  assert.deepEqual(spawnSyncCalls, [
    {
      cmd: "taskkill",
      args: ["/PID", "9001", "/T", "/F"],
      opts: { stdio: "ignore", timeout: 5_000 },
    },
  ]);
  assert.equal(fakeProcess.listenerCount("SIGINT"), 0);
  assert.equal(fakeProcess.listenerCount("SIGBREAK"), 0);
  assert.equal(fakeProcess.listenerCount("SIGTERM"), 0);
});

test("runWithTreeCleanup invokes win32 .cmd shims via cmd.exe with verbatim quoted args and rejects control chars", async () => {
  const fakeChild = new EventEmitter();
  fakeChild.pid = 9002;
  const spawnCalls = [];

  const runPromise = runWithTreeCleanup(
    ["C:\\Program Files\\pnpm\\pnpm.cmd", "exec", "turbo", "--filter=!eve"],
    {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      spawnImpl(cmd, args, opts) {
        spawnCalls.push({ cmd, args, opts });
        queueMicrotask(() => fakeChild.emit("exit", 0, null));
        return fakeChild;
      },
      processObj: new EventEmitter(),
    },
  );

  assert.equal(await runPromise, 0);
  assert.deepEqual(spawnCalls, [
    {
      cmd: "C:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/v:off",
        "/s",
        "/c",
        '""C:\\Program Files\\pnpm\\pnpm.cmd" "exec" "turbo" "--filter=!eve""',
      ],
      opts: {
        stdio: "inherit",
        detached: true,
        windowsHide: true,
        windowsVerbatimArguments: true,
      },
    },
  ]);

  for (const unsafe of ["exec\nwhoami", 'exec" & calc', "exec%PATH%"]) {
    assert.throws(
      () =>
        runWithTreeCleanup(["C:\\pnpm.cmd", unsafe], {
          platform: "win32",
          spawnImpl() {
            throw new Error("should not spawn");
          },
          processObj: new EventEmitter(),
        }),
      /control characters, quotes, or %/u,
    );
  }
});
