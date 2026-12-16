import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  SelfModificationHarness,
  cleanupRetainedCheckoutLock,
  recoverStaleCheckoutLock,
  waitForSelfModificationCleanup,
  withSelfModification,
} from "../evals/self-modification/harness.ts";

async function sourceTree() {
  const root = await mkdtemp(join(tmpdir(), "eve-selfmod-test-"));
  await mkdir(join(root, "nested"), { recursive: true });
  await writeFile(join(root, "keep.txt"), "baseline");
  await writeFile(join(root, "nested", "delete.txt"), "delete me");
  await writeFile(join(root, "nested", "binary.bin"), Buffer.from([0, 1, 2, 255]));
  return root;
}

async function temporaryCheckout(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const cwd = process.cwd();
  await mkdir(join(root, "agent"));
  process.chdir(root);
  t.after(async () => {
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function response(body = {}) {
  return new Response(JSON.stringify(body), { status: 200 });
}

function context(target, abortSignal = new AbortController().signal) {
  return {
    abortSignal,
    target,
    log() {},
    calledAgent() {},
    session: () => {
      throw new Error("session was not expected");
    },
  };
}

/** Mirrors a recorded eval turn. */
function completedTurn(sessionId, events = [], { input = {}, interactions = [] } = {}) {
  const call = { input, status: "completed" };
  return {
    sessionId,
    events,
    interactions,
    sessionEnded: false,
    expectOk() {},
    requireToolCall(name, { status = "completed" } = {}) {
      if (call.status !== status) throw new Error(`${name} is ${call.status}, not ${status}.`);
      return call;
    },
  };
}

/** The parent events of an agent call that starts task `taskId` and opens `childSessionId`. */
function agentCallEvents(childSessionId, taskId = "agent-1") {
  const name = "self__modify";
  const callId = `call-${taskId}`;
  return [
    {
      type: "task.started",
      scope: { turnId: "turn-1" },
      data: { kind: "agent", name, startedBy: { callId }, taskId },
    },
    { type: "call.started", scope: { turnId: "turn-1" }, data: { callId, taskId } },
    {
      type: "child.opened",
      scope: { taskId, turnId: "turn-1" },
      data: {
        name,
        owner: { callId },
        sessionId: childSessionId,
        stream: `/stream/${childSessionId}`,
      },
    },
  ];
}

function liveTurn(sessionId, events = []) {
  return {
    sessionId,
    events,
    async result() {
      return completedTurn(sessionId, events);
    },
  };
}

function targetFor({ calls = [], turns = {} } = {}) {
  return {
    kind: "local",
    async fetch(path, options = {}) {
      calls.push({ path, options });
      return response({ revision: "revision-after-cleanup" });
    },
    attach(sessionId) {
      return { watch: () => turns[sessionId] };
    },
  };
}

async function withHarness(run, setup = {}, makeContext = context) {
  const root = await sourceTree();
  const calls = [];
  const target = targetFor({ ...setup, calls });
  const harness = await SelfModificationHarness.create(makeContext(target), root);
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await harness.close();
    }
  };
  try {
    return await run({ harness, root, calls, target, close });
  } finally {
    await close();
    await rm(root, { recursive: true, force: true });
  }
}

async function assertTreeRestored(root) {
  assert.equal(await readFile(join(root, "keep.txt"), "utf8"), "baseline");
  assert.equal(await readFile(join(root, "nested", "delete.txt"), "utf8"), "delete me");
  assert.deepEqual(await readFile(join(root, "nested", "binary.bin")), Buffer.from([0, 1, 2, 255]));
  await assert.rejects(readFile(join(root, "unexpected.txt")));
}

test("close restores registry installer project files", async () => {
  const root = await mkdtemp(join(tmpdir(), "eve-selfmod-project-"));
  await mkdir(join(root, "agent"));
  await writeFile(join(root, ".env.example"), "EXISTING=original\n");
  await writeFile(join(root, "package.json"), '{"name":"original"}\n');
  const harness = await SelfModificationHarness.create(context(targetFor()), join(root, "agent"));
  try {
    await writeFile(join(root, ".env.example"), "EXISTING=changed\n");
    await writeFile(join(root, ".env.local"), "BROWSER_USE_API_KEY=\n");
    await writeFile(join(root, "package.json"), '{"name":"changed"}\n');
    await harness.close();
    assert.equal(await readFile(join(root, ".env.example"), "utf8"), "EXISTING=original\n");
    assert.equal(await readFile(join(root, "package.json"), "utf8"), '{"name":"original"}\n');
    await assert.rejects(readFile(join(root, ".env.local")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("close retires every session before restoring the complete source tree", async () => {
  const child = liveTurn("child");
  const verification = liveTurn("verification");
  const parentEvents = agentCallEvents(child.sessionId);
  const parent = liveTurn("parent", parentEvents);

  await withHarness(
    async ({ harness, root, calls, target, close }) => {
      let parentFinished = false;
      parent.result = async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        parentFinished = true;
        return completedTurn(parent.sessionId, parentEvents);
      };
      target.attach = () => ({
        watch() {
          assert.equal(parentFinished, true);
          return child;
        },
      });

      await harness.request("make a change");
      await harness.verify("verify it");
      await writeFile(join(root, "keep.txt"), "changed");
      await rm(join(root, "nested", "delete.txt"));
      await writeFile(join(root, "nested", "binary.bin"), Buffer.from([9, 8, 7]));
      await writeFile(join(root, "unexpected.txt"), "mutation");

      const retiring = Promise.withResolvers();
      const released = Promise.withResolvers();
      const fetch = target.fetch;
      target.fetch = async (path, options) => {
        if (path.endsWith("/child/end")) {
          retiring.resolve();
          await released.promise;
        }
        return fetch(path, options);
      };
      const closing = close();
      await retiring.promise;
      assert.equal(await readFile(join(root, "unexpected.txt"), "utf8"), "mutation");
      assert.equal(
        calls.some((call) => call.path.includes("/suspend?")),
        false,
      );
      released.resolve();
      await closing;

      assert.deepEqual(
        calls
          .filter((call) => call.path.endsWith("/end"))
          .map((call) => call.path)
          .sort(),
        [parent, child, verification].map((turn) => `/eve/v1/session/${turn.sessionId}/end`).sort(),
      );
      assert.ok(
        calls.findLastIndex((call) => call.path.endsWith("/end")) <
          calls.findIndex((call) => call.path.includes("/suspend?lease=")),
      );
      await assertTreeRestored(root);
    },
    {},
    (target) => {
      const t = context(target);
      let creations = 0;
      t.session = async () => ({ start: async () => (++creations === 1 ? parent : verification) });
      return t;
    },
  );
});

test("one end failure still retires other sessions and leaves unsafe source untouched", async () => {
  const root = await sourceTree();
  const calls = [];
  const target = targetFor({ calls });
  target.fetch = async (path, options = {}) => {
    calls.push({ path, options });
    if (path.includes("bad/end")) return new Response("no", { status: 500 });
    return response({ revision: "revision" });
  };
  const parentEvents = agentCallEvents("bad");
  // The public request path is used to populate both tracked sessions.
  const liveParent = {
    sessionId: "parent",
    events: parentEvents,
    async result() {
      return completedTurn("parent", parentEvents);
    },
  };
  target.attach = () => ({
    watch: () => ({
      sessionId: "bad",
      events: [],
      async result() {
        return completedTurn("bad");
      },
    }),
  });
  const t = context(target);
  t.session = async () => ({ start: async () => liveParent });
  const populated = await SelfModificationHarness.create(t, root);
  await populated.request("mutate");
  await writeFile(join(root, "keep.txt"), "unsafe mutation");
  await assert.rejects(populated.close(), /could not be retired/);
  assert.equal(await readFile(join(root, "keep.txt"), "utf8"), "unsafe mutation");
  assert.equal(calls.filter((call) => call.path.endsWith("/end")).length, 2);
  assert.equal(
    calls.some((call) => call.path.includes("/suspend?")),
    false,
  );
  target.fetch = targetFor({ calls }).fetch;
  await populated.close();
  await rm(root, { recursive: true, force: true });
});

test("close uses its own live cleanup signal after the eval signal is aborted", async () => {
  const controller = new AbortController();
  const calls = [];
  const root = await sourceTree();
  const target = targetFor({ calls });
  const harness = await SelfModificationHarness.create(context(target, controller.signal), root);
  controller.abort();
  await harness.close();
  assert.ok(calls.length > 0);
  assert.ok(
    calls.every(({ options }) => options.signal !== controller.signal && !options.signal.aborted),
  );
  await rm(root, { recursive: true, force: true });
});

test("source paths reject absolute paths and traversal", async () => {
  await withHarness(async ({ harness }) => {
    for (const path of ["../outside", "nested/../../outside", "/absolute", "nested\\..\\outside"]) {
      assert.throws(() => harness.readSource(path), /must be relative/);
      await assert.rejects(harness.writeSource(path, "bad"), /must be relative/);
    }
  });
});

test("assertOnlyChanged allows listed modifications and rejects unexpected or deleted files", async () => {
  await withHarness(async ({ harness, root, close }) => {
    await writeFile(join(root, "keep.txt"), "allowed");
    await harness.assertOnlyChanged(["keep.txt"]);
    await writeFile(join(root, "unexpected.txt"), "bad");
    await assert.rejects(
      harness.assertOnlyChanged(["keep.txt"]),
      /unrelated source file: unexpected.txt/,
    );
    await rm(join(root, "nested", "delete.txt"));
    await assert.rejects(
      harness.assertOnlyChanged(["keep.txt"]),
      /unrelated source file: nested\/delete.txt/,
    );
    await close();
  });
});

test("separate eval bundles serialize cleanup before the next source snapshot", async (t) => {
  const otherBundle = await import("../evals/self-modification/harness.ts?other-eval");
  const root = await temporaryCheckout(t, "eve-selfmod-serial-");
  await writeFile(join(root, "agent", "instructions.md"), "baseline");
  const restoring = Promise.withResolvers();
  const release = Promise.withResolvers();
  const target = targetFor();
  const fetch = target.fetch;
  target.fetch = async (path, options) => {
    if (path.includes("/suspend?")) {
      restoring.resolve();
      await release.promise;
    }
    return fetch(path, options);
  };
  const first = withSelfModification(context(target), async (harness) => {
    await harness.writeSource("instructions.md", "changed");
  });
  await restoring.promise;
  let secondStarted = false;
  const second = otherBundle.withSelfModification(context(targetFor()), async (harness) => {
    secondStarted = true;
    assert.equal(await harness.readSource("instructions.md"), "baseline");
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondStarted, false);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(secondStarted, true);
});

test("checkout lock rejects another ownerless or live-PID eval process before source mutation", async (t) => {
  for (const [label, owner] of [
    ["ownerless", undefined],
    ["live-PID", { pid: process.pid, startedAt: new Date().toISOString() }],
  ]) {
    await t.test(label, async (sub) => {
      const root = await temporaryCheckout(sub, "eve-selfmod-locked-");
      const lockDirectory = join(root, ".eve-self-modification-eval.lock");
      await mkdir(lockDirectory);
      if (owner !== undefined) {
        await writeFile(join(lockDirectory, "owner.json"), JSON.stringify(owner));
      }
      await writeFile(join(root, "agent", "instructions.md"), "baseline");
      let started = false;
      await assert.rejects(
        withSelfModification(context(targetFor()), async () => {
          started = true;
        }),
        /Another self-modification eval owns this checkout/,
      );
      assert.equal(started, false);
      assert.equal(await readFile(join(root, "agent", "instructions.md"), "utf8"), "baseline");
    });
  }
});

test("a failed eval restores source, releases its checkout lock, and preserves the failure", async (t) => {
  const root = await temporaryCheckout(t, "eve-selfmod-failed-");
  await writeFile(join(root, "agent", "instructions.md"), "baseline");
  const failure = new Error("authoring failed");
  await assert.rejects(
    withSelfModification(context(targetFor()), async (harness) => {
      await harness.writeSource("instructions.md", "changed");
      await harness.writeSource("tools/unexpected.ts", "unexpected");
      throw failure;
    }),
    (error) => error === failure,
  );
  assert.equal(await readFile(join(root, "agent", "instructions.md"), "utf8"), "baseline");
  await assert.rejects(readFile(join(root, "agent", "tools", "unexpected.ts")));
  await assert.rejects(readFile(join(root, ".eve-self-modification-eval.lock", "owner.json")));
});

test("waitForRebuild polls until the authored runtime revision changes", async () => {
  await withHarness(async ({ harness, target, close }) => {
    let reads = 0;
    const fetch = target.fetch;
    target.fetch = async (path, options) => {
      if (path === "/eve/v1/dev/runtime-artifacts") {
        reads += 1;
        return response({ revision: reads < 3 ? "before" : "after" });
      }
      return fetch(path, options);
    };

    const previous = await harness.runtimeRevision();
    assert.equal(await harness.waitForRebuild(previous), "after");
    assert.equal(reads, 3);
    await close();
  });
});

test("apply rejects a rebuild response without a runtime revision", async () => {
  await withHarness(async ({ harness, target, close }) => {
    let apply = true;
    target.fetch = async () => {
      if (apply) {
        apply = false;
        return response({});
      }
      return response({ revision: "cleanup-revision" });
    };
    await assert.rejects(harness.apply(), /did not return a runtime revision/);
    await close();
  });
});

test("request follows a continued agent task past stale child turns", async () => {
  const initialParent = liveTurn("parent", agentCallEvents("child"));
  const initialChild = liveTurn("child");
  initialChild.session = { state: { streamIndex: 10 } };
  const message = "Repair the existing inventory tool.";
  const continuation = {
    type: "call.started",
    scope: { turnId: "turn-2" },
    data: { callId: "call-2", taskId: "agent-1" },
  };
  const repairParent = liveTurn("parent", [continuation]);
  repairParent.result = async () =>
    completedTurn("parent", [continuation], { input: { taskId: "agent-1", message } });
  const diagnostic = liveTurn("child", [
    { type: "delivery.consumed", data: { parts: [{ kind: "text", text: "Diagnose only." }] } },
  ]);
  diagnostic.session = { state: { streamIndex: 20 } };
  const repaired = liveTurn("child", [
    ...diagnostic.events,
    { type: "delivery.consumed", data: { parts: [{ kind: "text", text: message }] } },
  ]);
  repaired.session = { state: { streamIndex: 30 } };
  const observed = [];
  await withHarness(async ({ harness, target }) => {
    const children = [initialChild, diagnostic, repaired];
    target.attach = (sessionId, options) => {
      observed.push({ sessionId, ...options });
      return { watch: () => children.shift() };
    };
    await harness.request("Create the tool.", { start: async () => initialParent });
    const result = await harness.request("Please repair it.", {
      start: async () => repairParent,
    });
    assert.deepEqual(result.child.events, repaired.events);
    assert.deepEqual(observed, [
      { sessionId: "child", startIndex: 0 },
      { sessionId: "child", startIndex: 10 },
      { sessionId: "child", startIndex: 20 },
    ]);
  });
});

test("stale dead-PID checkout lock restores source and project backups before reacquiring", async (t) => {
  const root = await temporaryCheckout(t, "eve-selfmod-stale-lock-");
  await writeFile(join(root, "agent", "instructions.md"), "baseline");
  await writeFile(join(root, "package.json"), '{"name":"original"}\n');
  let backupRoot;
  await SelfModificationHarness.create(context(targetFor()), {
    sourceRoot: join(root, "agent"),
    onBackupCreated: async (dir) => {
      backupRoot = dir;
    },
  });
  assert.equal(typeof backupRoot, "string");
  t.after(() => rm(backupRoot, { recursive: true, force: true }));

  // Mutate the checkout as if a previous eval process died mid-run.
  await writeFile(join(root, "agent", "instructions.md"), "dirty-from-dead-run");
  await writeFile(join(root, "agent", "extra.ts"), "stale");
  await writeFile(join(root, ".env.local"), "LEAKED=1\n");
  await writeFile(join(root, "package.json"), '{"name":"dirty"}\n');

  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.equal(typeof deadPid, "number");
  const lockDirectory = join(root, ".eve-self-modification-eval.lock");
  await mkdir(lockDirectory);
  await writeFile(
    join(lockDirectory, "owner.json"),
    JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), backupRoot }),
  );

  const calls = [];
  let observedBaseline;
  await withSelfModification(context(targetFor({ calls })), async (harness) => {
    assert.ok(calls.some((call) => call.path.includes("/suspend?lease=")));
    assert.ok(calls.some((call) => call.path.includes("/resume?lease=")));
    assert.ok(calls.some((call) => call.path.includes("/rebuild?force=1")));
    observedBaseline = await harness.readSource("instructions.md");
    await assert.rejects(readFile(join(root, "agent", "extra.ts")), { code: "ENOENT" });
    await assert.rejects(readFile(join(root, ".env.local")), { code: "ENOENT" });
    assert.equal(await readFile(join(root, "package.json"), "utf8"), '{"name":"original"}\n');
  });

  assert.equal(observedBaseline, "baseline");
  await assert.rejects(readFile(join(lockDirectory, "owner.json")), { code: "ENOENT" });
  await assert.rejects(readFile(join(backupRoot, "agent", "instructions.md")), { code: "ENOENT" });
});

test("stale dead-PID checkout lock ignores incomplete backup without modifying source", async (t) => {
  const root = await temporaryCheckout(t, "eve-selfmod-stale-partial-");
  await writeFile(join(root, "agent", "instructions.md"), "complete-baseline");
  const backupRoot = await mkdtemp(join(tmpdir(), "eve-selfmod-eval-"));
  t.after(() => rm(backupRoot, { recursive: true, force: true }));
  await mkdir(join(backupRoot, "agent"), { recursive: true });
  await writeFile(join(backupRoot, "agent", "instructions.md"), "truncated-partial");

  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.equal(typeof deadPid, "number");
  const lockDirectory = join(root, ".eve-self-modification-eval.lock");
  await mkdir(lockDirectory);
  await writeFile(
    join(lockDirectory, "owner.json"),
    JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), backupRoot }),
  );

  let observed;
  await withSelfModification(context(targetFor()), async (harness) => {
    observed = await harness.readSource("instructions.md");
  });
  assert.equal(observed, "complete-baseline");
  await assert.rejects(readFile(join(backupRoot, "agent", "instructions.md")), { code: "ENOENT" });
});

test("stale dead-PID checkout lock fails closed on unsafe backupRoot", async (t) => {
  const root = await temporaryCheckout(t, "eve-selfmod-stale-unsafe-");
  await writeFile(join(root, "agent", "instructions.md"), "baseline");
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.equal(typeof deadPid, "number");
  const lockDirectory = join(root, ".eve-self-modification-eval.lock");
  await mkdir(lockDirectory);
  await writeFile(
    join(lockDirectory, "owner.json"),
    JSON.stringify({
      pid: deadPid,
      startedAt: new Date().toISOString(),
      backupRoot: join(root, "not-in-tmpdir"),
    }),
  );

  let started = false;
  await assert.rejects(
    withSelfModification(context(targetFor()), async () => {
      started = true;
    }),
    /Another self-modification eval owns this checkout/,
  );
  assert.equal(started, false);
  const owner = JSON.parse(await readFile(join(lockDirectory, "owner.json"), "utf8"));
  assert.equal(owner.pid, deadPid);
});

test("stale-lock recovery holds checkout lock continuously while restoring", async (t) => {
  const root = await temporaryCheckout(t, "eve-selfmod-stale-mutex-");
  await writeFile(join(root, "agent", "instructions.md"), "baseline");
  let backupRoot;
  await SelfModificationHarness.create(context(targetFor()), {
    sourceRoot: join(root, "agent"),
    onBackupCreated: async (dir) => {
      backupRoot = dir;
    },
  });
  t.after(() => rm(backupRoot, { recursive: true, force: true }));
  await writeFile(join(root, "agent", "instructions.md"), "dirty");

  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.equal(typeof deadPid, "number");
  const lockDirectory = join(root, ".eve-self-modification-eval.lock");
  await mkdir(lockDirectory);
  await writeFile(
    join(lockDirectory, "owner.json"),
    JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), backupRoot }),
  );

  const recovering = Promise.withResolvers();
  const release = Promise.withResolvers();
  const target = targetFor();
  const baseFetch = target.fetch;
  let pausedOnce = false;
  target.fetch = async (path, options) => {
    if (!pausedOnce && path.includes("/suspend?")) {
      pausedOnce = true;
      recovering.resolve();
      await release.promise;
    }
    return baseFetch(path, options);
  };

  const run = withSelfModification(context(target), async (harness) => {
    assert.equal(await harness.readSource("instructions.md"), "baseline");
  });
  try {
    await Promise.race([recovering.promise, run]);
    const ownerDuringRecovery = JSON.parse(
      await readFile(join(lockDirectory, "owner.json"), "utf8"),
    );
    assert.equal(ownerDuringRecovery.pid, process.pid);
    assert.equal(ownerDuringRecovery.backupRoot, backupRoot);
    await assert.rejects(mkdir(lockDirectory), { code: "EEXIST" });
  } finally {
    release.resolve();
    await run.catch(() => {});
  }
  await run;
});

test("stale dead-PID reclaim.lock allows only one concurrent contender to take over", async (t) => {
  const root = await temporaryCheckout(t, "eve-selfmod-stale-reclaim-");
  await writeFile(join(root, "agent", "instructions.md"), "baseline");
  let backupRoot;
  await SelfModificationHarness.create(context(targetFor()), {
    sourceRoot: join(root, "agent"),
    onBackupCreated: async (dir) => {
      backupRoot = dir;
    },
  });
  t.after(() => rm(backupRoot, { recursive: true, force: true }));
  await writeFile(join(root, "agent", "instructions.md"), "dirty");

  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.equal(typeof deadPid, "number");
  const lockDirectory = join(root, ".eve-self-modification-eval.lock");
  await mkdir(lockDirectory);
  await writeFile(
    join(lockDirectory, "owner.json"),
    JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), backupRoot }),
  );
  await writeFile(join(lockDirectory, "reclaim.lock"), `${deadPid}\n`);

  const syncDir = await mkdtemp(join(tmpdir(), "eve-selfmod-sync-"));
  t.after(() => rm(syncDir, { recursive: true, force: true }));
  const harnessUrl = new URL("../evals/self-modification/harness.ts", import.meta.url).href;
  const workerScript = `
    import { readdir, stat, writeFile } from "node:fs/promises";
    import { join } from "node:path";
    import { withSelfModification } from ${JSON.stringify(harnessUrl)};
    const syncDir = ${JSON.stringify(syncDir)};
    const workerId = process.env.WORKER_ID;
    await writeFile(join(syncDir, "ready-" + workerId), "1");
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (await stat(join(syncDir, "go")).then(() => true, () => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const target = {
      kind: "local",
      async fetch() {
        return new Response(JSON.stringify({ revision: "rev" }), { status: 200 });
      },
    };
    const ctx = {
      abortSignal: new AbortController().signal,
      target,
      log() {},
      calledAgent() {},
      session() { throw new Error("unused"); },
    };
    try {
      await withSelfModification(ctx, async (harness) => {
        const text = await harness.readSource("instructions.md");
        if (text !== "baseline") throw new Error("unexpected source: " + text);
        await harness.writeSource("instructions.md", "worker-" + process.pid);
        const holdUntil = Date.now() + 1_000;
        while (Date.now() < holdUntil) {
          const entries = await readdir(syncDir);
          if (entries.filter((name) => name.startsWith("lost-")).length >= 2) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      });
      process.stdout.write("WON\\n");
    } catch (error) {
      await writeFile(join(syncDir, "lost-" + workerId), "1");
      process.stderr.write(String(error instanceof Error ? error.message : error) + "\\n");
      process.exitCode = 1;
    }
  `;

  const runWorker = (workerId) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript], {
        cwd: root,
        env: { ...process.env, WORKER_ID: String(workerId) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("close", (code) => resolve({ code, stderr, stdout }));
    });

  const workers = [runWorker(0), runWorker(1), runWorker(2)];
  const readyDeadline = Date.now() + 5_000;
  while (Date.now() < readyDeadline) {
    const ready = await Promise.all(
      [0, 1, 2].map((id) =>
        readFile(join(syncDir, `ready-${id}`)).then(
          () => true,
          () => false,
        ),
      ),
    );
    if (ready.every(Boolean)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await writeFile(join(syncDir, "go"), "1");
  const results = await Promise.all(workers);
  const winners = results.filter((result) => result.code === 0);
  const losers = results.filter((result) => result.code !== 0);
  assert.equal(winners.length, 1, `expected 1 winner, got ${JSON.stringify(results)}`);
  assert.equal(losers.length, 2, `expected 2 losers, got ${JSON.stringify(results)}`);
  for (const loser of losers) {
    assert.match(loser.stderr, /Another self-modification eval owns this checkout/);
  }
  assert.equal(await readFile(join(root, "agent", "instructions.md"), "utf8"), "baseline");
  await assert.rejects(readFile(join(lockDirectory, "owner.json")), { code: "ENOENT" });
});

test("stale dead-PID checkout lock without remaining backup is cleared on reacquire", async (t) => {
  const root = await temporaryCheckout(t, "eve-selfmod-stale-nobackup-");
  await writeFile(join(root, "agent", "instructions.md"), "baseline");
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.equal(typeof deadPid, "number");
  const lockDirectory = join(root, ".eve-self-modification-eval.lock");
  await mkdir(lockDirectory);
  await writeFile(
    join(lockDirectory, "owner.json"),
    JSON.stringify({
      pid: deadPid,
      startedAt: new Date().toISOString(),
      backupRoot: join(tmpdir(), "eve-selfmod-eval-missing"),
    }),
  );

  let ran = false;
  await withSelfModification(context(targetFor()), async () => {
    ran = true;
  });
  assert.equal(ran, true);
  await assert.rejects(readFile(join(lockDirectory, "owner.json")), { code: "ENOENT" });
});

test("recoverStaleCheckoutLock restores stale backup offline before dev server boot", async (t) => {
  const root = await temporaryCheckout(t, "eve-selfmod-offline-setup-");
  await writeFile(join(root, "agent", "instructions.md"), "baseline");
  await writeFile(join(root, "package.json"), '{"name":"original"}\n');
  let backupRoot;
  await SelfModificationHarness.create(context(targetFor()), {
    sourceRoot: join(root, "agent"),
    onBackupCreated: async (dir) => {
      backupRoot = dir;
    },
  });
  t.after(() => rm(backupRoot, { recursive: true, force: true }));
  await writeFile(join(root, "agent", "instructions.md"), "broken-syntax");
  await writeFile(join(root, "package.json"), '{"name":"dirty"}\n');

  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.equal(typeof deadPid, "number");
  const lockDirectory = join(root, ".eve-self-modification-eval.lock");
  await mkdir(lockDirectory);
  await writeFile(
    join(lockDirectory, "owner.json"),
    JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), backupRoot }),
  );

  await recoverStaleCheckoutLock(root);
  assert.equal(await readFile(join(root, "agent", "instructions.md"), "utf8"), "baseline");
  assert.equal(await readFile(join(root, "package.json"), "utf8"), '{"name":"original"}\n');
  await assert.rejects(readFile(join(lockDirectory, "owner.json")), { code: "ENOENT" });
});

test("cleanupRetainedCheckoutLock restores own retained backup offline after dev server close", async (t) => {
  t.after(() => {
    delete globalThis.__eveSelfModificationEvalIsolation?.failure;
  });
  const root = await temporaryCheckout(t, "eve-selfmod-offline-teardown-");
  await writeFile(join(root, "agent", "instructions.md"), "baseline");
  const target = targetFor();
  target.fetch = async (path) =>
    path.includes("/suspend?")
      ? new Response("closed", { status: 503 })
      : response({ revision: "revision" });
  await assert.rejects(
    withSelfModification(context(target), async (harness) => {
      await harness.writeSource("instructions.md", "dirty-on-timeout");
    }),
    /suspend.*failed: 503/,
  );
  assert.equal(await readFile(join(root, "agent", "instructions.md"), "utf8"), "dirty-on-timeout");

  await cleanupRetainedCheckoutLock(root);
  assert.equal(await readFile(join(root, "agent", "instructions.md"), "utf8"), "baseline");
  await assert.rejects(readFile(join(root, ".eve-self-modification-eval.lock", "owner.json")), {
    code: "ENOENT",
  });
});

test("close ignores 404 and 409 session-retire responses and releases the lock", async (t) => {
  for (const status of [404, 409]) {
    await t.test(`HTTP ${status}`, async (sub) => {
      const root = await temporaryCheckout(sub, `eve-selfmod-${status}-`);
      await writeFile(join(root, "agent", "instructions.md"), "baseline");
      const target = targetFor();
      const baseFetch = target.fetch;
      target.fetch = async (path, options) => {
        if (path.endsWith("/end")) return new Response("gone", { status });
        return baseFetch(path, options);
      };
      const ctx = context(target);
      ctx.session = async () => ({ start: async () => liveTurn(`ended-session-${status}`) });

      await withSelfModification(ctx, async (harness) => {
        await harness.verify("check");
      });
      await assert.rejects(readFile(join(root, ".eve-self-modification-eval.lock", "owner.json")), {
        code: "ENOENT",
      });
    });
  }
});

test("waitForSelfModificationCleanup waits for in-flight cleanup to complete", async (t) => {
  const root = await temporaryCheckout(t, "eve-selfmod-wait-cleanup-");
  await writeFile(join(root, "agent", "instructions.md"), "baseline");
  const restoring = Promise.withResolvers();
  const release = Promise.withResolvers();
  const target = targetFor();
  const baseFetch = target.fetch;
  target.fetch = async (path, options) => {
    if (path.includes("/suspend?")) {
      restoring.resolve();
      await release.promise;
    }
    return baseFetch(path, options);
  };

  const run = withSelfModification(context(target), async (harness) => {
    await harness.writeSource("instructions.md", "changed");
  });
  let waiting;
  let cleanupDone = false;
  try {
    await Promise.race([restoring.promise, run]);
    waiting = waitForSelfModificationCleanup().then(() => {
      cleanupDone = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(cleanupDone, false);
  } finally {
    release.resolve();
    await run.catch(() => {});
    await waiting?.catch(() => {});
  }
  await Promise.all([run, waiting]);
  assert.equal(cleanupDone, true);
});

test("cleanup failure after source restore still releases checkout lock", async (t) => {
  const root = await temporaryCheckout(t, "eve-selfmod-rebuild-failed-");
  await writeFile(join(root, "agent", "instructions.md"), "baseline");
  const target = targetFor();
  const baseFetch = target.fetch;
  target.fetch = async (path, options) => {
    if (path.includes("/rebuild?force=1")) return new Response("gone", { status: 500 });
    return baseFetch(path, options);
  };
  t.after(() => {
    delete globalThis.__eveSelfModificationEvalIsolation?.failure;
  });
  await assert.rejects(
    withSelfModification(context(target), async (harness) => {
      await harness.writeSource("instructions.md", "changed");
    }),
    /rebuild.*failed: 500/,
  );
  assert.equal(await readFile(join(root, "agent", "instructions.md"), "utf8"), "baseline");
  await assert.rejects(readFile(join(root, ".eve-self-modification-eval.lock", "owner.json")), {
    code: "ENOENT",
  });
});

test("cleanup failure retains a lock that identifies the source backup", async (t) => {
  t.after(() => {
    delete globalThis.__eveSelfModificationEvalIsolation?.failure;
  });
  const root = await temporaryCheckout(t, "eve-selfmod-cleanup-failed-");
  await writeFile(join(root, "agent", "instructions.md"), "baseline");
  const target = targetFor();
  target.fetch = async (path) =>
    path.includes("/suspend?")
      ? new Response("no", { status: 500 })
      : response({ revision: "revision" });
  await assert.rejects(
    withSelfModification(context(target), async (harness) => {
      await harness.writeSource("instructions.md", "changed");
    }),
    /suspend.*failed: 500/,
  );
  const owner = JSON.parse(
    await readFile(join(root, ".eve-self-modification-eval.lock", "owner.json"), "utf8"),
  );
  t.after(() => rm(owner.backupRoot, { recursive: true, force: true }));
  assert.equal(
    await readFile(join(owner.backupRoot, "agent", "instructions.md"), "utf8"),
    "baseline",
  );
});
