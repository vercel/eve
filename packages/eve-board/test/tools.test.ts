import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { BOARD_THREAD_SCOPED_TOOL_NAMES, BOARD_TOOL_NAMES } from "../extension/lib/authorize.ts";
import extension from "../extension/extension.ts";
import {
  defineBoardBoardsTool,
  defineBoardChannelsTool,
  defineBoardClaimTaskTool,
  defineBoardCompleteTaskTool,
  defineBoardCreateTaskTool,
  defineBoardDownloadTool,
  defineBoardFailTaskTool,
  defineBoardLabelTool,
  defineBoardNoteTool,
  defineBoardPostTool,
  defineBoardReadTool,
  defineBoardReleaseTaskTool,
  defineBoardReplyTool,
  defineBoardActorsTool,
  defineBoardAssignTaskTool,
  defineBoardBlockTaskTool,
  defineBoardCancelScheduleTool,
  defineBoardCancelTaskTool,
  defineBoardReactTool,
  defineBoardScheduleTool,
  defineBoardSchedulesTool,
  defineBoardTasksTool,
  defineBoardUnblockTaskTool,
  defineBoardUnwatchTool,
  defineBoardWatchesTool,
  defineBoardWatchTool,
  gateBoardTool,
} from "../extension/lib/tools.ts";
import { tagBoardSettlement } from "../extension/lib/claims.ts";
import { createBoardClient, type BoardThreadSummary } from "../extension/lib/client.ts";
import { summarizeTaskIndexPage, TASK_INDEX_COLUMNS } from "../extension/lib/tools/summarizers.ts";
import noReplyTool from "../extension/tools/no_reply.ts";
import unblockTaskTool from "../extension/tools/unblock_task.ts";
import { EVE_PRINCIPAL, accepts, runTool, startBoard } from "./helpers.ts";
import { setVercelBoardInterceptor } from "./setup.ts";

const settings = () => ({ profile: "helper" });
const files = new Map([["/workspace/after.png", new Uint8Array([137, 80, 78, 71])]]);
const run = (tool: unknown, input: unknown, callId: string, metadata: unknown = {}) =>
  runTool(tool, input, { callId, files, metadata });

test("the board tools post once per call, reply, label, and read back as the agent's profile", async () => {
  await startBoard();
  const post = defineBoardPostTool(settings);

  const root = await run(post, { channel: "dev", text: "Deploy checklist" }, "call-1");
  const retried = await run(post, { channel: "dev", text: "Deploy checklist" }, "call-1");
  assert.equal(retried.id, root.id);
  assert.equal(root.author, "eve/helper");

  await run(defineBoardReplyTool(settings), { id: root.id, text: "Migrations ran." }, "call-2");
  await run(defineBoardLabelTool(settings), { id: root.id, set: { status: "done" } }, "call-3");

  const thread = await run(defineBoardReadTool(settings), { id: root.id }, "call-4");
  assert.deepEqual(thread.message.labels, { status: "done" });
  assert.deepEqual(
    thread.replies.map((reply: { text: string }) => reply.text),
    ["Migrations ran."],
  );

  const listed = await run(defineBoardReadTool(settings), { channel: "dev" }, "call-5");
  assert.equal(listed.threads.length, 1);
  assert.equal(listed.threads[0].replies, 1);

  const { channels } = await run(defineBoardChannelsTool(settings), {}, "call-6");
  assert.deepEqual(channels, [{ path: "dev" }]);
});

test("a reply attaches files from the sandbox and warns about mentions that notified no one", async () => {
  await startBoard();
  const root = await run(
    defineBoardPostTool(settings),
    { channel: "dev", text: "Fix the header" },
    "call-1",
  );
  const reply = defineBoardReplyTool(settings);

  const shot = await run(reply, { id: root.id, attach: ["/workspace/after.png"] }, "call-2");
  assert.deepEqual(shot.attachments, ["after.png"]);
  assert.equal(shot.warning, undefined);

  await assert.rejects(
    run(
      reply,
      { id: root.id, text: "and", attach: ["/workspace/after.png", "/nope.txt"] },
      "call-3",
    ),
    /There is no file at \/nope\.txt in the sandbox/u,
  );

  const mention = await run(reply, { id: root.id, text: "Done, @nobody" }, "call-4");
  assert.match(mention.warning, /@nobody matched no one/u);

  const thread = await run(defineBoardReadTool(settings), { id: root.id }, "call-6");
  assert.equal(thread.replies.length, 2);
});

test("replies, notes, and schedules default to the session's own thread", async () => {
  await startBoard();
  const root = await run(defineBoardPostTool(settings), { channel: "dev", text: "Ship it" }, "c1");
  const session = { boardThread: root.id };

  const note = await run(
    defineBoardNoteTool(settings),
    { text: "Tried the cache." },
    "c2",
    session,
  );
  assert.equal(note.re, root.id);
  const reply = await run(defineBoardReplyTool(settings), { text: "Deployed." }, "c5", session);
  assert.equal(reply.re, root.id);
  const schedule = await run(
    defineBoardScheduleTool(settings),
    { in: "5m", text: "Check CI for the deploy." },
    "c3",
    session,
  );
  assert.equal(schedule.re, root.id);
  assert.ok(schedule.next);

  await assert.rejects(
    run(defineBoardNoteTool(settings), { text: "Nowhere." }, "c4"),
    /Pass the thread's `id`/u,
  );
});

test("task tools create a task, and settle tools name the claim the session holds", async () => {
  await startBoard();
  const created = await run(
    defineBoardCreateTaskTool(settings),
    { channel: "work/a", labels: { role: "review" }, text: "Review the limiter." },
    "c1",
  );
  assert.equal(created.task.state, "ready");

  const until = new Date(Date.now() + 60_000).toISOString();
  const held = { boardTask: { id: created.id, until } };
  assert.deepEqual(
    await run(defineBoardCompleteTaskTool(), { result: "Looks right." }, "c2", held),
    tagBoardSettlement({ result: "Looks right.", settled: "completed", task: created.id }),
  );
  assert.deepEqual(
    await run(defineBoardFailTaskTool(), { reason: "Too late." }, "c3", held),
    tagBoardSettlement({
      reason: "Too late.",
      settled: "failed",
      task: created.id,
    }),
  );
  await assert.rejects(
    run(defineBoardFailTaskTool(), { reason: "Too late." }, "c4", {
      boardTask: { id: created.id, until: new Date(Date.now() - 1_000).toISOString() },
    }),
    /You no longer hold board task/u,
  );
  await assert.rejects(
    run(defineBoardCompleteTaskTool(), {}, "c5"),
    /This session holds no board task/u,
  );
});

test("tasks lists a queue's tasks oldest first with owner, assignee, dependencies, reason, and cursor paging", async () => {
  const { as } = await startBoard();
  const create = defineBoardCreateTaskTool(settings);
  const first = await run(create, { channel: "work/a", text: "Fix the limiter." }, "t1");
  const second = await run(
    create,
    {
      channel: "work/b",
      labels: { role: "review" },
      needs: [first.id],
      text: "Review the limiter.",
    },
    "t2",
  );
  const { task: assigned } = await as("alice", "/tasks", {
    channel: "work/a",
    for: "vercel:user:alice+pi",
    text: "Alice's assigned task.",
  });
  const tasks = defineBoardTasksTool(settings);

  const open = await run(tasks, { channel: "work/", view: "full" }, "t3");
  assert.deepEqual(
    open.tasks.map((task: { id: string }) => task.id),
    [first.id, second.id, String(assigned.id)],
  );
  assert.equal(open.tasks[0].task.state, "ready");
  assert.equal(open.tasks[0].task.owner, EVE_PRINCIPAL);
  assert.deepEqual(open.tasks[1].task.needs, [first.id]);
  assert.equal(open.tasks[1].task.state, "waiting");
  assert.equal(open.tasks[2].task.owner, "vercel:user:alice");
  assert.equal(open.tasks[2].task.for, "vercel:user:alice+pi");

  const indexed = await run(tasks, { channel: "work/" }, "t3-index");
  assert.deepEqual(indexed.columns, TASK_INDEX_COLUMNS);
  assert.deepEqual(indexed.labelColumns, ["role"]);
  assert.deepEqual(
    indexed.tasks.map((row: unknown[]) => row[0]),
    [first.id, second.id, String(assigned.id)],
  );
  assert.equal(indexed.tasks[0][2], "ready");
  assert.equal(indexed.tasks[0][3], "Fix the limiter.");
  assert.equal(indexed.actors[indexed.tasks[0][4]], EVE_PRINCIPAL);
  assert.deepEqual(
    indexed.tasks[1][7].map((idx: number) =>
      idx < indexed.tasks.length
        ? [indexed.tasks[idx][0], indexed.tasks[idx][2]]
        : indexed.needs[idx - indexed.tasks.length],
    ),
    [[first.id, "ready"]],
  );
  assert.equal(indexed.needs.length, 0);
  assert.equal(indexed.tasks[1][2], "waiting");
  assert.deepEqual(indexed.tasks[1][9], ["review"]);
  assert.equal(indexed.actors[indexed.tasks[2][4]], "vercel:user:alice");
  assert.equal(indexed.actors[indexed.tasks[2][5]], "vercel:user:alice+pi");

  const dependents = await run(tasks, { channel: "work/", needs: first.id }, "t4");
  assert.deepEqual(
    dependents.tasks.map((row: unknown[]) => row[0]),
    [second.id],
  );

  const reviews = await run(tasks, { channel: "work/", label: ["role=review"] }, "t5");
  assert.deepEqual(
    reviews.tasks.map((row: unknown[]) => row[0]),
    [second.id],
  );

  const page = await run(tasks, { channel: "work/", limit: 1 }, "t6");
  assert.deepEqual(
    page.tasks.map((row: unknown[]) => row[0]),
    [first.id],
  );
  const next = await run(tasks, { after: page.cursor, channel: "work/", limit: 1 }, "t7");
  assert.deepEqual(
    next.tasks.map((row: unknown[]) => row[0]),
    [second.id],
  );
});

test("claim_task works end-to-end from a non-board session for complete, fail, block, release, and queue polling", async () => {
  const { as } = await startBoard();
  const slack = { channelKind: "channel:slack", metadata: {} };
  const claim = defineBoardClaimTaskTool(settings);
  const complete = defineBoardCompleteTaskTool(settings);
  const fail = defineBoardFailTaskTool(settings);
  const block = defineBoardBlockTaskTool(settings);
  const release = defineBoardReleaseTaskTool(settings);
  const reply = defineBoardReplyTool(settings);
  const read = defineBoardReadTool(settings);
  const tasks = defineBoardTasksTool(settings);

  const { task: first } = await as("alice", "/tasks", {
    channel: "eve/perf",
    labels: { role: "fix" },
    text: "Land #1.",
  });
  const { task: second } = await as("alice", "/tasks", {
    channel: "eve/perf",
    labels: { role: "fix" },
    text: "Land #2.",
  });

  const claimed = await runTool(claim, { id: String(first.id) }, { ...slack, callId: "cl1" });
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.task.id, String(first.id));
  assert.ok(claimed.until);

  const progress = await runTool(reply, { text: "Checked #1." }, { ...slack, callId: "rp1" });
  assert.equal(progress.re, String(first.id));
  const note = await runTool(
    defineBoardNoteTool(settings),
    { text: "Working note on #1." },
    { ...slack, callId: "nt1" },
  );
  assert.equal(note.re, String(first.id));
  await assert.rejects(
    runTool(
      defineBoardScheduleTool(settings),
      { in: "5m", text: "Check back." },
      { ...slack, callId: "sc1" },
    ),
    /Pass the thread's `id`/u,
  );
  assert.deepEqual(
    (await runTool(defineBoardSchedulesTool(settings), {}, { ...slack, callId: "sc2" })).schedules,
    [],
  );

  await assert.rejects(
    runTool(claim, { id: String(second.id) }, { ...slack, callId: "cl-dup" }),
    /already holds board task/u,
  );

  assert.deepEqual(
    await runTool(complete, { result: "Merged in #1." }, { ...slack, callId: "co1" }),
    { result: "Merged in #1.", settled: "completed", task: String(first.id) },
  );

  const queued = await runTool(
    claim,
    { channel: "eve/perf", from: ["vercel:user:alice"], label: { role: "fix" } },
    { ...slack, callId: "cl2" },
  );
  assert.equal(queued.claimed, true);
  assert.equal(queued.task.id, String(second.id));

  await runTool(release, {}, { ...slack, callId: "rel1" });
  assert.equal((await run(read, { id: String(second.id) }, "rd0")).message.task.state, "ready");

  await runTool(claim, { id: String(second.id) }, { ...slack, callId: "cl3" });
  await runTool(
    block,
    { kind: "needs_input", reason: "Keep the legacy flag?" },
    { ...slack, callId: "bl1" },
  );
  assert.equal((await run(read, { id: String(second.id) }, "rd1")).message.task.state, "blocked");

  const { task: third } = await as("alice", "/tasks", { channel: "eve/perf", text: "Drop #3." });
  await runTool(claim, { id: String(third.id) }, { ...slack, callId: "cl4" });
  await runTool(fail, { reason: "Superseded." }, { ...slack, callId: "fa1" });

  const all = await run(tasks, { channel: "eve/perf", state: "all", view: "full" }, "ls1");
  assert.deepEqual(
    all.tasks.map(
      (task: { task: { state: string; result: string | null; reason: string | null } }) => [
        task.task.state,
        task.task.result,
        task.task.reason,
      ],
    ),
    [
      ["completed", "Merged in #1.", null],
      ["blocked", null, null],
      ["failed", null, "Superseded."],
    ],
  );
  assert.equal(
    (await run(read, { id: String(third.id) }, "rd2")).message.task.reason,
    "Superseded.",
  );

  const empty = await runTool(
    claim,
    { channel: "eve/perf", from: ["vercel:user:alice"] },
    { ...slack, callId: "cl-empty" },
  );
  assert.deepEqual(empty, { claimed: false, task: null });
});

test("claim_task enforces input validation, scope, default board-watcher auth, custom authorizeClaim, and release_task refuses fixed claim-watch tasks", async () => {
  const { as } = await startBoard();
  const claim = defineBoardClaimTaskTool(settings);
  const { task } = await as("alice", "/tasks", { channel: "work/a", text: "Do it." });

  await assert.rejects(run(claim, {}, "v1"), /Pass `id` to claim one task, or `channel`/u);
  await assert.rejects(run(claim, { channel: "work/", id: String(task.id) }, "v2"), /not both/u);
  await assert.rejects(
    run(claim, { from: ["vercel:user:alice"], id: String(task.id) }, "v3"),
    /apply only when claiming from a `channel` queue/u,
  );
  await assert.rejects(
    run(claim, { id: String(task.id) }, "v4", {
      boardTask: { id: "99", until: new Date(Date.now() + 60_000).toISOString() },
    }),
    /already holds board task #99/u,
  );
  await assert.rejects(
    runTool(claim, { id: String(task.id) }, { auth: null, callId: "a1" }),
    /Only a signed-in caller, an agent schedule, or an internal board watch/u,
  );
  await assert.rejects(
    runTool(
      claim,
      { id: String(task.id) },
      {
        auth: {
          attributes: {},
          authenticator: "none",
          principalId: "anon",
          principalType: "anonymous",
        },
        callId: "a2",
      },
    ),
    /Only a signed-in caller, an agent schedule, or an internal board watch/u,
  );
  for (const deniedKind of ["workflow", "external", "unknown"]) {
    await assert.rejects(
      runTool(
        claim,
        { id: String(task.id) },
        {
          auth: { attributes: { actor_kind: deniedKind }, authenticator: "board-watcher" },
          callId: `a-deny-${deniedKind}`,
        },
      ),
      /not a synced external user, CI workflow, or unrecognized board actor/u,
    );
  }

  for (const [label, attributes] of [
    ["person", { actor_kind: "person" }],
    ["agent", { actor_kind: "agent" }],
    ["deployment", { actor_kind: "deployment" }],
    ["self-schedule", { actor_kind: "unknown", self_schedule: "true" }],
  ] as const) {
    const allowed = await runTool(
      claim,
      { id: String(task.id) },
      { auth: { attributes, authenticator: "board-watcher" }, callId: `bw-${label}` },
    );
    assert.equal(allowed.claimed, true, label);
    await run(defineBoardReleaseTaskTool(settings), {}, `rel-bw-${label}`);
  }

  const watchAuthDenies = defineBoardClaimTaskTool(() => ({
    authorize: () => false,
    profile: "helper",
  }));
  const unaffectedByWatchAuthorize = await run(watchAuthDenies, { id: String(task.id) }, "wa-1");
  assert.equal(unaffectedByWatchAuthorize.claimed, true);
  await run(defineBoardReleaseTaskTool(settings), {}, "rel-wa-1");

  const narrowed = defineBoardClaimTaskTool(() => ({
    can: { "other/": ["read", "label"] as const },
    profile: "helper",
  }));
  await assert.rejects(
    run(narrowed, { channel: "work/" }, "s1"),
    /may not claim tasks in "work\/"/u,
  );

  const seen: unknown[] = [];
  const restricted = defineBoardClaimTaskTool(() => ({
    authorizeClaim: async (request) => {
      seen.push({
        action: request.action,
        board: request.board,
        ...(request.taskId !== undefined && { taskId: request.taskId }),
        ...(request.claimChannel !== undefined && { claimChannel: request.claimChannel }),
      });
      return request.claimChannel === "work/";
    },
    profile: "helper",
  }));
  await assert.rejects(
    run(restricted, { id: String(task.id) }, "a4"),
    /not authorized to claim board tasks/u,
  );
  const byQueue = await run(restricted, { channel: "work/", from: ["vercel:user:alice"] }, "a5");
  assert.equal(byQueue.claimed, true);
  assert.deepEqual(seen, [
    { action: "claim_task", board: "default", claimChannel: "work/a", taskId: String(task.id) },
    { action: "claim_task", board: "default", claimChannel: "work/" },
  ]);
  await run(defineBoardReleaseTaskTool(settings), {}, "rel-a5");

  const throwingClaimAuth = defineBoardClaimTaskTool(() => ({
    authorizeClaim: async () => {
      throw new Error("postgres://secret-claim-db/fail");
    },
    profile: "helper",
  }));
  await assert.rejects(
    run(throwingClaimAuth, { id: String(task.id) }, "a-err"),
    (error: unknown) =>
      error instanceof Error &&
      /not authorized to claim board tasks/u.test(error.message) &&
      !error.message.includes("secret-claim-db"),
  );

  const until = new Date(Date.now() + 60_000).toISOString();
  const watchHeld = {
    boardTask: { id: String(task.id), until },
    boardWatch: "w-1",
  };
  await assert.rejects(
    run(defineBoardReleaseTaskTool(settings), {}, "rel-watch", watchHeld),
    /came from this agent's claim watch, which would claim it straight back/u,
  );
  assert.deepEqual(
    await run(defineBoardReleaseTaskTool(settings), {}, "rel-resolver", {
      boardTask: { id: String(task.id), until },
      boardWatch: null,
    }),
    tagBoardSettlement({ settled: "released", task: String(task.id) }),
  );
  await assert.rejects(
    run(defineBoardReleaseTaskTool(settings), {}, "rel-none"),
    /This session holds no board task/u,
  );

  const scheduled = await runTool(
    claim,
    { id: String(task.id) },
    {
      auth: {
        attributes: {},
        authenticator: "app",
        principalId: "eve:app",
        principalType: "runtime",
      },
      callId: "sched1",
      channelKind: "schedule",
    },
  );
  assert.equal(scheduled.claimed, true);
  await run(defineBoardReleaseTaskTool(settings), {}, "rel-sched1");
});

test("schedule enforces default board-watcher auth, cross-board isolation, and custom authorizeClaim", async () => {
  await startBoard();
  const url = process.env.BOARD_URL!;
  const root = await run(defineBoardPostTool(settings), { channel: "work/a", text: "CI" }, "p1");
  const schedule = defineBoardScheduleTool(settings);
  const session = { boardChannel: "work/a", boardThread: root.id };

  await assert.rejects(
    runTool(
      schedule,
      { in: "5m", text: "Check." },
      { auth: null, callId: "s-null", metadata: session },
    ),
    /Only a signed-in caller, an agent schedule, or an internal board watch may schedule board check-ins/u,
  );
  await assert.rejects(
    runTool(
      schedule,
      { in: "5m", text: "Check." },
      {
        auth: {
          attributes: {},
          authenticator: "none",
          principalId: "anon",
          principalType: "anonymous",
        },
        callId: "s-anon",
        metadata: session,
      },
    ),
    /Only a signed-in caller, an agent schedule, or an internal board watch may schedule board check-ins/u,
  );
  for (const deniedKind of ["workflow", "external", "unknown"]) {
    await assert.rejects(
      runTool(
        schedule,
        { in: "5m", text: "Check." },
        {
          auth: { attributes: { actor_kind: deniedKind }, authenticator: "board-watcher" },
          callId: `s-deny-${deniedKind}`,
          metadata: session,
        },
      ),
      /not a synced external user, CI workflow, or unrecognized board actor/u,
    );
  }

  for (const [label, attributes] of [
    ["person", { actor_kind: "person" }],
    ["agent", { actor_kind: "agent" }],
    ["deployment", { actor_kind: "deployment" }],
    ["self-schedule", { actor_kind: "unknown", self_schedule: "true" }],
  ] as const) {
    const allowed = await runTool(
      schedule,
      { in: "5m", text: `Check ${label}.` },
      {
        auth: { attributes, authenticator: "board-watcher" },
        callId: `s-allow-${label}`,
        metadata: session,
      },
    );
    assert.equal(allowed.re, root.id, label);
  }

  const fromSignedIn = await runTool(
    schedule,
    { id: root.id, in: "5m", text: "Signed in check." },
    { callId: "s-user" },
  );
  assert.equal(fromSignedIn.re, root.id);

  const fromAppSchedule = await runTool(
    schedule,
    { id: root.id, in: "5m", text: "App schedule check." },
    {
      auth: {
        attributes: {},
        authenticator: "app",
        principalId: "eve:app",
        principalType: "runtime",
      },
      callId: "s-app",
      channelKind: "schedule",
    },
  );
  assert.equal(fromAppSchedule.re, root.id);

  const watchAuthDenies = defineBoardScheduleTool(() => ({
    authorize: () => false,
    profile: "helper",
  }));
  assert.equal(
    (await run(watchAuthDenies, { id: root.id, in: "5m", text: "Not watch-gated." }, "s-wa")).re,
    root.id,
  );

  const multiSchedule = defineBoardScheduleTool(() => ({
    boards: { "*": false, a: { url }, b: { url: `${url}/b` } },
    profile: "helper",
  }));
  await assert.rejects(
    runTool(
      multiSchedule,
      { board: "a", id: root.id, in: "5m", text: "Cross-board." },
      {
        auth: {
          attributes: { actor_kind: "person", board_key: "b" },
          authenticator: "board-watcher",
        },
        callId: "s-cross",
        metadata: { board: "b" },
      },
    ),
    /Board callers may only schedule check-ins on their own board.*authorizeClaim/u,
  );

  const seen: unknown[] = [];
  const restricted = defineBoardScheduleTool(() => ({
    authorizeClaim: async (request) => {
      seen.push({
        action: request.action,
        board: request.board,
        ...(request.claimChannel !== undefined && { claimChannel: request.claimChannel }),
      });
      return request.claimChannel === "work/a";
    },
    profile: "helper",
  }));
  await assert.rejects(
    run(restricted, { in: "5m", text: "Denied channel." }, "s-c1", {
      boardChannel: "other",
      boardThread: root.id,
    }),
    /not authorized to schedule board check-ins/u,
  );
  assert.equal(
    (await run(restricted, { in: "5m", text: "Allowed metadata channel." }, "s-c2", session)).re,
    root.id,
  );
  assert.equal(
    (await run(restricted, { id: root.id, in: "5m", text: "Allowed fetched channel." }, "s-c3")).re,
    root.id,
  );
  assert.deepEqual(seen, [
    { action: "schedule", board: "default", claimChannel: "other" },
    { action: "schedule", board: "default", claimChannel: "work/a" },
    { action: "schedule", board: "default", claimChannel: "work/a" },
  ]);

  const throwing = defineBoardScheduleTool(() => ({
    authorizeClaim: async () => {
      throw new Error("postgres://secret-schedule-db/fail");
    },
    profile: "helper",
  }));
  await assert.rejects(
    run(throwing, { id: root.id, in: "5m", text: "Fail closed." }, "s-err"),
    (error: unknown) =>
      error instanceof Error &&
      /not authorized to schedule board check-ins/u.test(error.message) &&
      !error.message.includes("secret-schedule-db"),
  );
});

test("parallel claim_task calls in one session acquire at most one task and leave the other ready", async () => {
  const { as } = await startBoard();
  const claim = defineBoardClaimTaskTool(settings);
  const read = defineBoardReadTool(settings);
  const { task: first } = await as("alice", "/tasks", { channel: "work/a", text: "First." });
  const { task: second } = await as("alice", "/tasks", { channel: "work/a", text: "Second." });

  const [one, two] = await Promise.allSettled([
    runTool(claim, { id: String(first.id) }, { callId: "p1", sessionId: "session-race" }),
    runTool(claim, { id: String(second.id) }, { callId: "p2", sessionId: "session-race" }),
  ]);

  assert.equal(one.status, "fulfilled");
  assert.equal(two.status, "rejected");
  assert.match((two.reason as Error).message, /already claiming a board task/u);
  assert.equal((await run(read, { id: String(first.id) }, "rd-p1")).message.task.state, "claimed");
  assert.equal((await run(read, { id: String(second.id) }, "rd-p2")).message.task.state, "ready");

  await runTool(
    defineBoardReleaseTaskTool(settings),
    {},
    { callId: "rel-p1", sessionId: "session-race" },
  );
  const next = await runTool(
    claim,
    { id: String(second.id) },
    { callId: "p3", sessionId: "session-race" },
  );
  assert.equal(next.claimed, true);
  assert.equal(next.task.id, String(second.id));
});

test("read pages a channel by its cursor, and reads only the replies after a message", async () => {
  const { as } = await startBoard();
  const post = defineBoardPostTool(settings);
  const read = defineBoardReadTool(settings);
  await run(post, { channel: "dev", text: "First" }, "p1");
  const first = await run(read, { channel: "dev" }, "r1");
  assert.deepEqual(
    first.threads.map((thread: { message: { text: string } }) => thread.message.text),
    ["First"],
  );
  await run(post, { channel: "dev", text: "Second" }, "p2");
  const since = await run(read, { after: first.cursor, channel: "dev" }, "r2");
  assert.deepEqual(
    since.threads.map((thread: { message: { text: string } }) => thread.message.text),
    ["Second"],
  );

  const root = await run(post, { channel: "dev", text: "Thread" }, "p3");
  const reply = defineBoardReplyTool(settings);
  const one = await run(reply, { id: root.id, text: "One" }, "p4");
  await run(reply, { id: root.id, text: "Two" }, "p5");
  const newer = await run(read, { after: one.id, id: root.id }, "r3");
  assert.deepEqual(
    newer.replies.map((message: { text: string }) => message.text),
    ["Two"],
  );

  const { actors } = await run(defineBoardActorsTool(settings), {}, "a1");
  const selfHandle = actors.find((actor: { handle: string }) =>
    actor.handle.endsWith("/helper"),
  )?.handle;
  assert.ok(selfHandle);
  const mentioned = (await as("alice", "/messages", {
    channel: "dev",
    text: `Paging @${selfHandle} about CVE-42.`,
  })) as { message: { id: string } };
  const byText = await run(read, { channel: "dev", text: "CVE-42" }, "r5");
  assert.deepEqual(
    byText.threads.map((thread: { message: { id: string } }) => thread.message.id),
    [mentioned.message.id],
  );
  const byMention = await run(read, { channel: "dev", mentions: "me" }, "r6");
  assert.deepEqual(
    byMention.threads.map((thread: { message: { id: string } }) => thread.message.id),
    [mentioned.message.id],
  );

  await assert.rejects(run(read, {}, "r4"), /Pass `id`, `link`, or `channel`/u);
});

test("a reply with `after` refuses when the thread moved on, and a label change checks its condition", async () => {
  await startBoard();
  const root = await run(defineBoardPostTool(settings), { channel: "dev", text: "Ship it?" }, "p1");
  const reply = defineBoardReplyTool(settings);
  const answer = await run(reply, { id: root.id, text: "Tests pass." }, "p2");
  await assert.rejects(run(reply, { after: root.id, id: root.id, text: "Shipping." }, "p3"), {
    code: "newer_message",
  });
  await run(reply, { after: answer.id, id: root.id, text: "Shipping." }, "p4");

  const label = defineBoardLabelTool(settings);
  await run(label, { id: root.id, set: { status: "open" } }, "l1");
  await assert.rejects(
    run(label, { id: root.id, if: { status: "closed" }, set: { status: "done" } }, "l2"),
  );
  await run(label, { id: root.id, if: { status: "open" }, set: { status: "done" } }, "l3");
  const thread = await run(defineBoardReadTool(settings), { id: root.id }, "r1");
  assert.equal(thread.message.labels.status, "done");
});

test("schedules lists the session's check-ins, and actors finds handles to mention", async () => {
  const { as } = await startBoard();
  const root = await run(defineBoardPostTool(settings), { channel: "dev", text: "CI" }, "p1");
  const thread = { boardThread: root.id };
  const scheduled = await run(
    defineBoardScheduleTool(settings),
    { in: "1h", text: "Check CI." },
    "s1",
    thread,
  );
  const listed = await run(defineBoardSchedulesTool(settings), {}, "s2", thread);
  assert.deepEqual(
    listed.schedules.map((schedule: { id: string }) => schedule.id),
    [scheduled.id],
  );

  await as("alice", "/messages", { channel: "dev", text: "Hi." });
  const found = await run(defineBoardActorsTool(settings), { search: "ali" }, "a1");
  assert.deepEqual(
    found.actors.map((actor: { handle: string }) => actor.handle),
    ["alice"],
  );
});

test("idle_tools_offered: rare tools are deferred and all four task settlement tools are always offered and validate on call", async () => {
  const deferred = (tool: unknown) => (tool as { deferred?: boolean }).deferred === true;
  for (const define of [
    defineBoardNoteTool,
    defineBoardLabelTool,
    defineBoardScheduleTool,
    defineBoardCancelScheduleTool,
    defineBoardSchedulesTool,
    defineBoardBoardsTool,
    defineBoardChannelsTool,
    defineBoardActorsTool,
    defineBoardCreateTaskTool,
    defineBoardCancelTaskTool,
    defineBoardUnblockTaskTool,
    defineBoardTasksTool,
    defineBoardClaimTaskTool,
    defineBoardWatchTool,
    defineBoardWatchesTool,
    defineBoardUnwatchTool,
  ]) {
    assert.equal(deferred(define(settings)), true, define.name);
  }
  for (const define of [
    defineBoardReadTool,
    defineBoardReplyTool,
    defineBoardPostTool,
    defineBoardReactTool,
    defineBoardCompleteTaskTool,
    defineBoardBlockTaskTool,
    defineBoardFailTaskTool,
    defineBoardReleaseTaskTool,
  ]) {
    assert.equal(deferred(define(settings)), false, define.name);
  }
  assert.equal(Symbol.for("eve.dynamic") in noReplyTool, false);
  assert.equal(deferred(noReplyTool), false);
  assert.equal((noReplyTool as { endsTurn?: unknown }).endsTurn, true);

  const approvalOf = (tool: unknown) => (tool as { approval?: (ctx: unknown) => unknown }).approval;
  assert.equal(approvalOf(defineBoardWatchTool(settings))?.({}), "user-approval");
  assert.equal(approvalOf(defineBoardUnwatchTool(settings))?.({}), "user-approval");
  assert.equal(approvalOf(defineBoardClaimTaskTool(settings)), undefined);
  assert.equal(approvalOf(defineBoardTasksTool(settings)), undefined);
  assert.equal(approvalOf(defineBoardWatchesTool(settings)), undefined);

  const settlementNames = ["complete_task", "block_task", "fail_task", "release_task"] as const;
  const idleCtx = {
    channel: { kind: "board", metadata: {} },
    memo: async <T>(_key: unknown, fn: () => T | Promise<T>) => await fn(),
    session: { auth: { current: null } },
    turn: null,
  };
  const offered = await Promise.all(
    settlementNames.map(async (name) => {
      const sentinel = (await import(`../extension/tools/${name}.ts`)).default as Record<
        symbol,
        (ctx: unknown) => Promise<unknown>
      >;
      return await sentinel[Symbol.for("eve.dynamic")]!(idleCtx);
    }),
  );
  assert.equal(offered.filter((tool) => tool !== null).length, 4);

  for (const [tool, input] of [
    [defineBoardCompleteTaskTool(settings), { result: "Done." }],
    [defineBoardBlockTaskTool(settings), { reason: "Which region?" }],
    [defineBoardFailTaskTool(settings), { reason: "Blocked." }],
    [defineBoardReleaseTaskTool(settings), {}],
  ] as const) {
    await assert.rejects(run(tool, input, "idle-call"), /This session holds no board task/u);
  }
});

test("board errors carry the board's hint in their message and keep their code", async () => {
  const failure = (frozen = false) => {
    const error = Object.assign(new Error("The task is claimed."), {
      code: "task_claimed",
      hint: "Claim another with `claim --ready`.",
    });
    return frozen ? Object.freeze(error) : error;
  };
  const previousUrl = process.env.BOARD_URL;
  delete process.env.BOARD_URL;
  setVercelBoardInterceptor({
    board() {
      const fake = {
        as() {
          return fake;
        },
        tasks: {
          async claim() {
            throw failure();
          },
          held() {
            return {
              async renew() {
                throw failure(true);
              },
            };
          },
        },
      };
      return fake as never;
    },
    async listBoards() {
      return { boards: [], defaultBoardId: null };
    },
  });
  try {
    const client = createBoardClient({ name: "hint-check-board", profile: "helper" });
    for (const act of [
      () => client.claim("t-1"),
      () =>
        client
          .held({ epoch: 1, taskId: "t-1", token: "tok", until: "2099-01-01T00:00:00Z" })
          .renew(),
    ]) {
      await assert.rejects(act(), {
        code: "task_claimed",
        message: "The task is claimed. Claim another with `claim --ready`.",
      });
    }
  } finally {
    setVercelBoardInterceptor(null);
    if (previousUrl !== undefined) process.env.BOARD_URL = previousUrl;
  }
});

test("the task tools accept only results, reasons, and hold kinds the board stores", () => {
  assert.equal(accepts(defineBoardCompleteTaskTool(), { result: "x".repeat(1_000) }), true);
  assert.equal(accepts(defineBoardCompleteTaskTool(), { result: "x".repeat(1_001) }), false);
  assert.equal(accepts(defineBoardFailTaskTool(), { reason: "x".repeat(1_001) }), false);
  assert.equal(
    accepts(defineBoardBlockTaskTool(), { kind: "needs_input", reason: "Which region?" }),
    true,
  );
  assert.equal(
    accepts(defineBoardBlockTaskTool(), { kind: "Needs input", reason: "Which region?" }),
    false,
  );
  assert.equal(
    accepts(defineBoardCancelTaskTool(settings), { id: "1", reason: "x".repeat(1_000) }),
    true,
  );
  assert.equal(
    accepts(defineBoardCancelTaskTool(settings), { id: "1", reason: "x".repeat(1_001) }),
    false,
  );
  assert.equal(accepts(defineBoardCancelTaskTool(settings), { id: "1", reason: "" }), false);
  assert.equal(accepts(defineBoardCancelTaskTool(settings), { id: "1", reason: "   " }), false);
});

test("authorizeTool gates every board tool fail-closed and memoizes per turn", async () => {
  const createMemo = () => {
    const cache = new Map<string, unknown>();
    return async <T>(key: unknown, fn: () => T | Promise<T>): Promise<T> => {
      const k = JSON.stringify(key);
      if (cache.has(k)) return cache.get(k) as T;
      const value = await fn();
      cache.set(k, value);
      return value;
    };
  };
  const resolve = async (
    sentinel: unknown,
    auth: unknown,
    channel: { readonly kind: string; readonly metadata: Record<string, unknown> } = {
      kind: "github",
      metadata: {},
    },
    options: { readonly memo?: ReturnType<typeof createMemo>; readonly turnId?: string } = {},
  ) =>
    await (sentinel as Record<symbol, (ctx: unknown) => Promise<unknown>>)[
      Symbol.for("eve.dynamic")
    ]!({
      channel,
      memo: options.memo ?? createMemo(),
      session: { auth: { current: auth } },
      turn: options.turnId === undefined ? null : { id: options.turnId },
    });

  const dummy = defineBoardReadTool(settings);
  const unrestricted = gateBoardTool(
    "read",
    () => ({}),
    () => dummy,
  );
  assert.equal(await resolve(unrestricted, null), dummy);

  const seen: { tool: string; kind: string; principalId: string | null }[] = [];
  const gated = gateBoardTool(
    "read",
    () => ({
      authorizeTool: async ({ tool, auth, channel }) => {
        seen.push({
          kind: channel.kind,
          principalId: auth?.principalId ?? null,
          tool,
        });
        return channel.kind === "board" && auth?.principalType === "user";
      },
    }),
    () => dummy,
  );
  const memo = createMemo();
  assert.equal(
    await resolve(
      gated,
      { principalId: "u1", principalType: "user" },
      { kind: "github", metadata: {} },
      { memo, turnId: "turn-1" },
    ),
    null,
  );
  assert.equal(
    await resolve(
      gated,
      { principalId: "u1", principalType: "user" },
      { kind: "github", metadata: {} },
      { memo, turnId: "turn-1" },
    ),
    null,
  );
  assert.equal(seen.length, 1);

  assert.equal(
    await resolve(
      gated,
      { principalId: "u1", principalType: "user" },
      { kind: "board", metadata: { boardChannel: "fixes" } },
      { memo, turnId: "turn-2" },
    ),
    dummy,
  );
  assert.deepEqual(seen, [
    { kind: "github", principalId: "u1", tool: "read" },
    { kind: "board", principalId: "u1", tool: "read" },
  ]);

  const calls: string[] = [];
  const byName = (tool: "read" | "post") =>
    gateBoardTool(
      tool,
      () => ({
        authorizeTool: ({ tool: name }) => {
          calls.push(name);
          return name === "read";
        },
      }),
      () => dummy,
    );
  const sharedMemo = createMemo();
  const user = { principalId: "u1", principalType: "user" };
  assert.equal(
    await resolve(byName("read"), user, undefined, { memo: sharedMemo, turnId: "t" }),
    dummy,
  );
  assert.equal(
    await resolve(byName("post"), user, undefined, { memo: sharedMemo, turnId: "t" }),
    null,
  );
  assert.equal(
    await resolve(byName("read"), user, undefined, { memo: sharedMemo, turnId: "t" }),
    dummy,
  );
  assert.deepEqual(calls, ["read", "post"]);
  await resolve(byName("post"), user, undefined, { memo: sharedMemo });
  await resolve(byName("post"), user, undefined, { memo: sharedMemo });
  assert.deepEqual(calls, ["read", "post", "post", "post"]);

  const throwing = gateBoardTool(
    "post",
    () => ({
      authorizeTool: () => {
        throw new Error("secret db failure");
      },
    }),
    () => dummy,
  );
  assert.equal(await resolve(throwing, { principalId: "u1", principalType: "user" }), null);

  const toolFiles = (await readdir(fileURLToPath(new URL("../extension/tools", import.meta.url))))
    .filter((file) => file.endsWith(".ts"))
    .map((file) => file.slice(0, -3))
    .filter((name) => name !== "no_reply")
    .sort();
  assert.deepEqual(toolFiles, [...BOARD_TOOL_NAMES].sort());

  extension({
    authorizeTool: ({ tool, channel }) => channel.kind === "board" && tool !== "watch",
  });
  try {
    const toolExports = await Promise.all(
      BOARD_TOOL_NAMES.map(async (name) => [
        name,
        (await import(`../extension/tools/${name}.ts`)).default,
      ]),
    );
    const heldMeta = {
      boardTask: { id: "1", until: new Date(Date.now() + 60_000).toISOString() },
    };
    for (const [name, tool] of toolExports) {
      assert.equal(
        await resolve(tool, null, { kind: "github", metadata: heldMeta }),
        null,
        `${name} must be hidden on github turns`,
      );
      if (name === "watch" || name === "unblock_task") {
        assert.equal(
          await resolve(tool, null, { kind: "board", metadata: heldMeta }),
          null,
          `${name} must be hidden when denied or missing explicit opt-in`,
        );
      } else {
        assert.notEqual(
          await resolve(tool, null, { kind: "board", metadata: heldMeta }),
          null,
          `${name} must be offered on authorized board turns`,
        );
        assert.notEqual(
          await resolve(tool, null, { kind: "board", metadata: {} }),
          null,
          `${name} must be offered on authorized idle board turns`,
        );
      }
    }
  } finally {
    extension({});
  }
});

test("create_task takes a for actor and assign_task moves it within the principal and refuses another principal's task", async () => {
  const { as } = await startBoard();
  const created = await run(
    defineBoardCreateTaskTool(settings),
    { channel: "work/a", for: `${EVE_PRINCIPAL}+reviewer`, text: "Review it." },
    "a1",
  );
  assert.equal(created.task.for, `${EVE_PRINCIPAL}+reviewer`);

  const assign = defineBoardAssignTaskTool(settings);
  const moved = await run(assign, { actor: `${EVE_PRINCIPAL}+merger`, id: created.id }, "a2");
  assert.equal(moved.task.for, `${EVE_PRINCIPAL}+merger`);
  const opened = await run(assign, { actor: null, id: created.id }, "a3");
  assert.equal(opened.task.for, null);

  const { task: alices } = await as("alice", "/tasks", { channel: "work/a", text: "Alice's." });
  await assert.rejects(
    run(assign, { actor: `${EVE_PRINCIPAL}+merger`, id: String(alices.id) }, "a4"),
    /owner|own/iu,
  );
});

test("cancel_task cancels ready, waiting, blocked, and claimed tasks within scope, handles terminal tasks idempotently, and rejects out-of-scope or unowned tasks", async () => {
  const { as } = await startBoard();
  assert.ok(BOARD_TOOL_NAMES.includes("cancel_task"));

  const scopedSettings = () => ({
    can: { "work/a": ["read", "post", "label"] as const },
    profile: "helper",
  });
  const create = defineBoardCreateTaskTool(scopedSettings);
  const cancel = defineBoardCancelTaskTool(scopedSettings);
  const claim = defineBoardClaimTaskTool(scopedSettings);
  const complete = defineBoardCompleteTaskTool(scopedSettings);

  const readyTask = await run(create, { channel: "work/a", text: "Ready task" }, "ct-ready");
  const canceledReady = await run(
    cancel,
    { id: readyTask.id, reason: "  Superseded by PR #10  " },
    "ct-cancel-ready",
  );
  assert.equal(canceledReady.canceled, true);
  assert.equal(canceledReady.task.task.state, "canceled");
  assert.equal(canceledReady.task.task.reason, "Superseded by PR #10");

  const canceledAgain = await run(
    cancel,
    { id: readyTask.id, reason: "Second attempt" },
    "ct-cancel-ready-again",
  );
  assert.equal(canceledAgain.canceled, false);
  assert.equal(canceledAgain.task.task.state, "canceled");
  assert.equal(canceledAgain.task.task.reason, "Superseded by PR #10");

  const prereq = await run(create, { channel: "work/a", text: "Prerequisite" }, "ct-prereq");
  const waitingTask = await run(
    create,
    { channel: "work/a", needs: [prereq.id], text: "Waiting task" },
    "ct-waiting",
  );
  assert.equal(waitingTask.task.state, "waiting");
  const canceledWaiting = await run(
    cancel,
    { id: waitingTask.id, reason: "No longer needed" },
    "ct-cancel-waiting",
  );
  assert.equal(canceledWaiting.canceled, true);
  assert.equal(canceledWaiting.task.task.state, "canceled");
  assert.equal(canceledWaiting.task.task.reason, "No longer needed");

  const blockedTask = await run(create, { channel: "work/a", text: "Blocked task" }, "ct-blocked");
  const workerClient = createBoardClient({ profile: "worker" });
  const workerHeldBlocked = await workerClient.claim(blockedTask.id);
  await workerClient
    .held(workerHeldBlocked)
    .block("Waiting on reviewer sign-off", { kind: "awaiting_approval" });
  const canceledBlocked = await run(
    cancel,
    { id: blockedTask.id, reason: "Duplicate of merged work" },
    "ct-cancel-blocked",
  );
  assert.equal(canceledBlocked.canceled, true);
  assert.equal(canceledBlocked.task.task.state, "canceled");
  assert.equal(canceledBlocked.task.task.blocked, null);
  assert.equal(canceledBlocked.task.task.reason, "Duplicate of merged work");
  await workerClient.reply(blockedTask.id, { text: "Late approval reply" });
  const afterReply = await workerClient.thread(blockedTask.id);
  assert.equal(afterReply.message.task?.state, "canceled");
  assert.equal(afterReply.message.task?.blocked, null);

  const claimedByOther = await run(
    create,
    { channel: "work/a", text: "Claimed by worker" },
    "ct-claimed-other",
  );
  const workerClaim = await workerClient.claim(claimedByOther.id);
  const canceledClaimedOther = await run(
    cancel,
    { id: claimedByOther.id, reason: "Closed upstream" },
    "ct-cancel-claimed-other",
  );
  assert.equal(canceledClaimedOther.canceled, true);
  assert.equal(canceledClaimedOther.task.task.state, "canceled");
  assert.equal(canceledClaimedOther.task.task.holder, null);
  assert.equal(canceledClaimedOther.task.task.reason, "Closed upstream");
  await assert.rejects(workerClient.held(workerClaim).complete("Late result"), {
    code: "claim_lost",
  });

  const claimedBySelf = await run(
    create,
    { channel: "work/a", text: "Claimed by self" },
    "ct-claimed-self",
  );
  await run(claim, { id: claimedBySelf.id }, "ct-claim-self");
  const canceledSelf = await run(
    cancel,
    { id: claimedBySelf.id, reason: "Self-canceled" },
    "ct-cancel-self",
  );
  assert.equal(canceledSelf.canceled, true);
  assert.equal(canceledSelf.task.task.state, "canceled");
  await assert.rejects(
    run(complete, { result: "Should fail after cancel" }, "ct-complete-after-cancel"),
    /This session holds no board task/u,
  );

  await run(claim, { id: prereq.id }, "ct-claim-prereq");
  await run(complete, { result: "Shipped" }, "ct-complete-prereq");
  const cancelCompleted = await run(
    cancel,
    { id: prereq.id, reason: "Already shipped" },
    "ct-cancel-completed",
  );
  assert.equal(cancelCompleted.canceled, false);
  assert.equal(cancelCompleted.task.task.state, "completed");
  assert.equal(cancelCompleted.task.task.result, "Shipped");

  const outOfScope = await createBoardClient({ profile: "helper" }).createTask("work/b", {
    text: "Out of scope",
  });
  await assert.rejects(
    run(cancel, { id: outOfScope.id, reason: "Out of scope" }, "ct-oob"),
    /not found/iu,
  );

  const readOnlyCancel = defineBoardCancelTaskTool(() => ({
    can: { "work/a": ["read"] as const },
    profile: "helper",
  }));
  const stillOpen = await run(create, { channel: "work/a", text: "Still open" }, "ct-ro-open");
  await assert.rejects(
    run(readOnlyCancel, { id: stillOpen.id, reason: "Read only" }, "ct-ro"),
    /owner|own/iu,
  );

  const { task: alices } = await as("alice", "/tasks", { channel: "work/a", text: "Alice's task" });
  await assert.rejects(
    run(cancel, { id: String(alices.id), reason: "Not mine" }, "ct-unowned"),
    /owner|own/iu,
  );
  await assert.rejects(
    run(
      cancel,
      { id: readyTask.id, reason: "Verify auth runs before idempotency" },
      "ct-unowned-finished",
    ).then(() =>
      run(
        defineBoardCancelTaskTool(() => ({
          can: { "work/a": ["read"] as const },
          profile: "helper",
        })),
        { id: readyTask.id, reason: "Read-only on finished" },
        "ct-ro-finished",
      ),
    ),
    /owner|own/iu,
  );
});

test("unblock_task requires explicit authorizeUnblock opt-in even with broad authorizeTool, lifts holds truthfully under concurrency, and enforces scope and ownership", async () => {
  const { as } = await startBoard();
  assert.ok(BOARD_TOOL_NAMES.includes("unblock_task"));

  const dynCtx = {
    channel: { kind: "board", metadata: {} },
    memo: async <T>(_key: unknown, fn: () => T | Promise<T>) => await fn(),
    session: { auth: { current: null } },
    turn: { id: "turn-ub-gate" },
  };
  const mountedResolve = Reflect.get(unblockTaskTool, Symbol.for("eve.dynamic")) as (
    ctx: unknown,
  ) => Promise<unknown>;

  extension({ can: { "work/a": ["read", "post", "label"] }, profile: "builder" });
  assert.equal(await mountedResolve(dynCtx), null);

  extension({
    authorizeTool: ({ channel, tool }) => channel.kind === "board" && tool !== "watch",
    can: { "work/a": ["read", "post", "label"] },
    profile: "builder",
  });
  assert.equal(await mountedResolve(dynCtx), null);

  extension({
    authorizeTool: ({ tool }) => tool !== "unblock_task",
    authorizeUnblock: () => true,
    can: { "work/a": ["read", "post", "label"] },
    profile: "builder",
  });
  assert.equal(await mountedResolve(dynCtx), null);

  extension({
    authorizeTool: ({ tool }) => tool === "unblock_task",
    authorizeUnblock: () => true,
    can: { "work/a": ["read", "post", "label"] },
    profile: "orchestrator",
  });
  assert.notEqual(await mountedResolve(dynCtx), null);

  const unconfiguredUnblock = defineBoardUnblockTaskTool(() => ({
    authorizeTool: ({ channel, tool }) => channel.kind === "board" && tool !== "watch",
    can: { "work/a": ["read", "post", "label"] as const },
    profile: "builder",
  }));
  const deniedUnblock = defineBoardUnblockTaskTool(() => ({
    authorizeUnblock: () => false,
    can: { "work/a": ["read", "post", "label"] as const },
    profile: "builder",
  }));
  const throwingUnblock = defineBoardUnblockTaskTool(() => ({
    authorizeUnblock: () => {
      throw new Error("secret unblock db failure");
    },
    can: { "work/a": ["read", "post", "label"] as const },
    profile: "builder",
  }));

  const allowUnblock = () => true;
  const scopedSettings = () => ({
    authorizeUnblock: allowUnblock,
    can: { "work/a": ["read", "post", "label"] as const },
    profile: "helper",
  });
  const create = defineBoardCreateTaskTool(scopedSettings);
  const unblock = defineBoardUnblockTaskTool(scopedSettings);
  const claim = defineBoardClaimTaskTool(scopedSettings);
  const complete = defineBoardCompleteTaskTool(scopedSettings);
  const workerClient = createBoardClient({ profile: "worker" });

  const standalone = await run(create, { channel: "work/a", text: "Standalone task" }, "ub-1");
  const heldStandalone = await workerClient.claim(standalone.id);
  await workerClient
    .held(heldStandalone)
    .block("[waiting on vercel:user:alice] Merge PR #410?", { kind: "awaiting_approval" });

  await assert.rejects(
    run(unconfiguredUnblock, { id: standalone.id }, "ub-unconfigured"),
    /authorizeUnblock/iu,
  );
  await assert.rejects(run(deniedUnblock, { id: standalone.id }, "ub-denied"), /not authorized/iu);
  await assert.rejects(run(throwingUnblock, { id: standalone.id }, "ub-throw"), /not authorized/iu);

  const [concurrentA, concurrentB] = await Promise.all([
    run(unblock, { id: standalone.id, reason: "  PR #410 merged on GitHub  " }, "ub-2a"),
    run(unblock, { id: standalone.id }, "ub-2b"),
  ]);
  assert.equal("unblocked" in concurrentA, false);
  assert.equal("unblocked" in concurrentB, false);
  assert.equal(concurrentA.reason, "PR #410 merged on GitHub");
  assert.equal(concurrentB.reason, undefined);
  assert.equal(concurrentA.task.task.state, "ready");
  assert.equal(concurrentA.task.task.blocked, null);
  assert.equal(concurrentB.task.task.state, "ready");
  assert.equal(concurrentB.task.task.blocked, null);

  const prereq = await run(create, { channel: "work/a", text: "Prereq" }, "ub-prereq");
  const depBlocked = await createBoardClient({ profile: "helper" }).createTask("work/a", {
    needs: [prereq.id],
    text: "Blocked dependent",
  });
  await run(claim, { id: standalone.id }, "ub-claim");
  const unblockedClaimed = await run(unblock, { id: standalone.id }, "ub-claimed");
  assert.equal(unblockedClaimed.task.task.state, "claimed");

  await run(complete, { result: "Done" }, "ub-complete");
  const unblockedCompleted = await run(unblock, { id: standalone.id }, "ub-completed");
  assert.equal(unblockedCompleted.task.task.state, "completed");

  const readOnlyUnblock = defineBoardUnblockTaskTool(() => ({
    authorizeUnblock: allowUnblock,
    can: { "work/a": ["read"] as const },
    profile: "helper",
  }));
  await assert.rejects(run(readOnlyUnblock, { id: standalone.id }, "ub-ro-done"), /owner|own/iu);
  await assert.rejects(run(readOnlyUnblock, { id: depBlocked.id }, "ub-ro-wait"), /owner|own/iu);

  const outOfScope = await createBoardClient({ profile: "helper" }).createTask("work/b", {
    text: "Out of scope task",
  });
  const heldOob = await workerClient.claim(outOfScope.id);
  await workerClient.held(heldOob).block("Blocked out of scope");
  await assert.rejects(run(unblock, { id: outOfScope.id }, "ub-oob"), /not found/iu);

  const { task: alices } = await as("alice", "/tasks", { channel: "work/a", text: "Alice task" });
  await assert.rejects(run(unblock, { id: String(alices.id) }, "ub-unowned"), /owner|own/iu);
});

test("tasks index view resolves 120 off-page needs, distinguishes truncated needs, fits 120 realistic hosted-ID mixed tasks under 32 KB, and updates read copy", async () => {
  await startBoard();
  const readDesc = defineBoardReadTool(settings).description.toLowerCase();
  assert.equal(readDesc.includes("no search"), false);
  assert.ok(readDesc.includes("at least 3 characters"));

  const scopedSettings = () => ({
    can: { "work/a": ["read", "post", "label"] as const },
    profile: "helper",
  });
  const create = defineBoardCreateTaskTool(scopedSettings);
  const tasks = defineBoardTasksTool(scopedSettings);
  const workerClient = createBoardClient({ profile: "worker" });

  const failedPrereq = await run(
    create,
    { channel: "work/a", labels: { role: "backend" }, text: "Failed prerequisite\nDetails" },
    "idx-fail-prereq",
  );
  const failedClaim = await workerClient.claim(failedPrereq.id);
  await workerClient.held(failedClaim).fail("Broken upstream");

  const completedTask = await run(
    create,
    { channel: "work/a", text: "Completed task" },
    "idx-complete-task",
  );
  const completedClaim = await workerClient.claim(completedTask.id);
  await workerClient.held(completedClaim).complete("Merged PR #411");

  const oobPrereq = await createBoardClient({ profile: "helper" }).createTask("work/secret", {
    text: "Secret prerequisite",
  });

  const longReason = "x".repeat(200);
  const blocked = await createBoardClient({ profile: "helper" }).createTask("work/a", {
    labels: {
      "goal.slug": "close-loops",
      "intent.parent": "persist and retrieve intent",
      "origin.thread": "msg_origin_1",
      pr: "https://github.com/org/repo/pull/410",
      role: "review",
      verdict: "ship",
    },
    needs: [failedPrereq.id, oobPrereq.id],
    text: `Implement Board schedule mutex\n${"Very long multi-line brief\n".repeat(100)}`,
  });
  const reply = await workerClient.reply(blocked.id, { text: "Progress reply" });

  const held = await run(
    create,
    {
      channel: "work/a",
      labels: { role: "review" },
      text: "Held task\nWaiting on approval",
    },
    "idx-held",
  );
  const heldClaim = await workerClient.claim(held.id);
  await workerClient
    .held(heldClaim)
    .block(`[waiting on vercel:user:alice] ${longReason}`, { kind: "awaiting_approval" });

  const page = await run(tasks, { channel: "work/a", state: "open" }, "idx-list");
  assert.equal(page.tasks.length, 2);
  assert.equal(page.truncatedNeeds, undefined);
  assert.deepEqual(page.columns, TASK_INDEX_COLUMNS);
  assert.deepEqual(page.labelColumns, [
    "role",
    "goal.slug",
    "intent.parent",
    "origin.thread",
    "pr",
    "verdict",
  ]);
  assert.deepEqual(page.strings, ["review"]);

  const waitingRow = page.tasks.find((row: unknown[]) => row[0] === blocked.id);
  assert.equal(page.channels[waitingRow[1]], "work/a");
  assert.equal(waitingRow[2], "waiting");
  assert.equal(waitingRow[3], "Implement Board schedule mutex");
  assert.equal(page.actors[waitingRow[4]], EVE_PRINCIPAL);
  assert.deepEqual(
    waitingRow[7].map((idx: number) =>
      idx < page.tasks.length
        ? [page.tasks[idx][0], page.tasks[idx][2]]
        : page.needs[idx - page.tasks.length],
    ),
    [
      [failedPrereq.id, "failed"],
      [oobPrereq.id, "unknown"],
    ],
  );
  assert.equal(waitingRow[8], null);
  assert.deepEqual(waitingRow[9], [
    0,
    "close-loops",
    "persist and retrieve intent",
    "msg_origin_1",
    "https://github.com/org/repo/pull/410",
    "ship",
  ]);
  assert.equal(waitingRow[10], 1);
  assert.equal(waitingRow[12], Date.parse(reply.createdAt));

  const heldRow = page.tasks.find((row: unknown[]) => row[0] === held.id);
  assert.equal(heldRow[2], "blocked");
  assert.equal(heldRow[3], "Held task");
  assert.equal(heldRow[8][0], "awaiting_approval");
  assert.equal(page.actors[heldRow[8][1]], "vercel:user:alice");
  assert.equal(heldRow[8][2].length, 160);
  assert.ok(heldRow[8][2].endsWith("…"));
  assert.deepEqual(heldRow[9], [0]);

  const failedPage = await run(tasks, { channel: "work/a", state: "failed" }, "idx-failed");
  assert.equal(failedPage.tasks.length, 1);
  assert.deepEqual(failedPage.labelColumns, ["role"]);
  assert.equal(failedPage.actors[failedPage.tasks[0][4]], EVE_PRINCIPAL);
  assert.deepEqual(failedPage.tasks[0][9], ["backend"]);
  assert.equal(failedPage.tasks[0][13], null);
  assert.equal(failedPage.tasks[0][14], "Broken upstream");

  const completedPage = await run(tasks, { channel: "work/a", state: "completed" }, "idx-done");
  assert.equal(completedPage.tasks.length, 1);
  assert.deepEqual(completedPage.labelColumns, []);
  assert.equal(completedPage.tasks[0][13], "Merged PR #411");
  assert.equal(completedPage.tasks[0][14], undefined);

  await assert.rejects(
    run(tasks, { channel: "work/a", limit: 101, view: "full" }, "idx-full-limit"),
    /limit.*100/iu,
  );

  const benchClient = createBoardClient({ profile: "helper" });
  const largeBrief = "Detailed multi-paragraph task brief. ".repeat(60);
  const prereqIds: string[] = [];
  for (let i = 0; i < 120; i += 1) {
    const p = await benchClient.createTask("bench/prereqs", { text: `Prereq ${i}` });
    const c = await workerClient.claim(p.id);
    await workerClient.held(c).fail("upstream failed");
    prereqIds.push(p.id);
  }
  for (let i = 0; i < 120; i += 1) {
    await benchClient.createTask("bench/journal", {
      for: `${EVE_PRINCIPAL}+builder`,
      labels: {
        "origin.thread": "msg_root_1",
        role: "builder",
      },
      needs: [prereqIds[i]!],
      text: `Open loop task #${i + 1}\n${largeBrief}`,
    });
  }
  const benchTasks = defineBoardTasksTool(settings);
  const benchPage = await run(benchTasks, { channel: "bench/journal", state: "open" }, "idx-120");
  assert.equal(benchPage.tasks.length, 120);
  assert.equal(benchPage.truncatedNeeds, undefined);
  for (let i = 0; i < 120; i += 1) {
    assert.deepEqual(
      benchPage.tasks[i][7].map((idx: number) =>
        idx < benchPage.tasks.length
          ? [benchPage.tasks[idx][0], benchPage.tasks[idx][2]]
          : benchPage.needs[idx - benchPage.tasks.length],
      ),
      [[prereqIds[i], "failed"]],
    );
  }
  const liveBytes = Buffer.byteLength(JSON.stringify(benchPage), "utf8");
  assert.ok(liveBytes < 32_768, `Expected 120 assigned live rows < 32 KB, got ${liveBytes} bytes`);

  const hostedId = (i: number) => `msg_${String(i).padStart(8, "0")}-aaaa-bbbb-cccc-000000000001_1`;
  const hostedActors = [
    "tenant:project:prj_0000000000000000000000000001:production+agent-builder",
    "tenant:project:prj_0000000000000000000000000001:production+agent-reviewer",
    "tenant:project:prj_0000000000000000000000000001:production+agent-lead",
  ];
  const hostedChannels = ["team/alpha/journal", "team/beta/journal", "team/gamma/journal"];
  const hostedIntents = [
    "persist and retrieve intent to close loops",
    "stabilize task queue throughput and recovery",
    "ship board search and compact task index",
  ];
  const hostedNeedStates = new Map<string, string>();
  const onPagePrereqs = [
    ...Array.from({ length: 36 }, (_, idx) => hostedId(idx)),
    ...Array.from({ length: 4 }, (_, idx) => hostedId(87 + idx)),
  ];
  const offPagePrereqs = Array.from({ length: 24 }, (_, idx) => {
    const id = hostedId(2000 + idx);
    hostedNeedStates.set(id, "failed");
    return id;
  });
  const distinctPrereqs = [...onPagePrereqs, ...offPagePrereqs];
  const longHoldReason = `[waiting on tenant:user:0000000000000001] ${"PR ready for merge review after green CI checks, reviewer ship verdict, and owner sign-off on deployment rollout across all regions. ".padEnd(135, ".")}`;
  const hostedSummaries: BoardThreadSummary[] = [];
  for (let i = 0; i < 120; i += 1) {
    const isHeld = i < 36;
    const isWaiting = i >= 36 && i < 87;
    const state = isHeld ? "blocked" : isWaiting ? "waiting" : "ready";
    const waitIdx = i - 36;
    const taskNeeds = isWaiting
      ? waitIdx < 36
        ? [distinctPrereqs[waitIdx % 64]!, distinctPrereqs[(waitIdx + 36) % 64]!]
        : [distinctPrereqs[waitIdx % 64]!]
      : [];
    const labels: Record<string, string> = {
      "intent.parent": hostedIntents[i % hostedIntents.length]!,
      "origin.thread": hostedId(1000 + (i % 57)),
    };
    if (i % 2 === 0) labels.pr = `https://github.com/acme/repo/pull/${8300 + i}`;
    if (i % 3 === 0) labels.verdict = i % 6 === 0 ? "ship" : "fix-first";
    if (i % 4 === 0) labels["goal.slug"] = "close-open-loops";
    const createdAt = `2026-12-29T04:00:00.${String(100 + i).padStart(3, "0")}Z`;
    const hasReplies = i < 84;
    const lastCreatedAt = hasReplies
      ? `2026-12-29T04:30:00.${String(200 + i).padStart(3, "0")}Z`
      : createdAt;
    const msg = {
      attachments: [],
      author: null,
      by: { actor: hostedActors[0]!, principal: EVE_PRINCIPAL, profile: "agent-builder" },
      channel: hostedChannels[i % hostedChannels.length]!,
      createdAt,
      deleted: false,
      id: hostedId(i),
      labels,
      noSync: false,
      re: null,
      task: {
        blocked: isHeld ? { kind: "awaiting_approval", reason: longHoldReason } : null,
        claim: null,
        for: hostedActors[i % hostedActors.length]!,
        needs: taskNeeds,
        owner: EVE_PRINCIPAL,
        reason: null,
        result: null,
        state,
      },
      text: `Implement feature slice #${i + 1} for compact board queue\n${largeBrief}`,
      thread: hostedId(i),
    };
    hostedSummaries.push({
      last: hasReplies ? { ...msg, createdAt: lastCreatedAt, id: hostedId(5000 + i) } : null,
      message: msg,
      replies: hasReplies ? 5 : 0,
    });
  }
  const hostedPage = summarizeTaskIndexPage(
    hostedId(119),
    hostedSummaries,
    hostedNeedStates,
    false,
  );
  assert.ok(hostedPage.strings.includes(hostedIntents[0]!));
  assert.equal(hostedPage.needs.length, 24);
  assert.equal(String(hostedPage.tasks[0][3]).length, 35);
  assert.equal(String((hostedPage.tasks[0][8] as readonly unknown[])[2]).length, 135);
  const hostedBytes = Buffer.byteLength(JSON.stringify(hostedPage), "utf8");
  assert.ok(
    hostedBytes < 32_768,
    `Expected 120 heavy-dependency hosted-ID mixed rows < 32 KB, got ${hostedBytes} bytes`,
  );

  const labelTitledSummaries: BoardThreadSummary[] = hostedSummaries.map((summary, i) => ({
    ...summary,
    message: {
      ...summary.message,
      labels: {
        ...summary.message.labels,
        summary: `Implement feature slice #${i + 1} for compact board queue`,
      },
      text: largeBrief,
    },
  }));
  const labelTitledPage = summarizeTaskIndexPage(
    hostedId(119),
    labelTitledSummaries,
    hostedNeedStates,
    false,
    { titleLabel: "summary" },
  );
  assert.ok(!labelTitledPage.labelColumns.includes("summary"));
  assert.ok(labelTitledPage.labelColumns.includes("origin.thread"));
  assert.equal(String(labelTitledPage.tasks[0][3]), "Implement feature slice #1 for com…");
  const labelTitledBytes = Buffer.byteLength(JSON.stringify(labelTitledPage), "utf8");
  assert.ok(
    labelTitledBytes < 32_768,
    `Expected 120 label-titled hosted-ID mixed rows < 32 KB, got ${labelTitledBytes} bytes`,
  );

  const titledTasksTool = defineBoardTasksTool(() => ({ titleLabel: "summary" }));
  const titledTask = await benchClient.createTask("titled/journal", {
    labels: { role: "review", summary: "Review compact board task index design" },
    text: "Repeated boilerplate brief prefix\nDetails",
  });
  const titledIndex = await run(titledTasksTool, { channel: "titled/journal" }, "idx-titled-index");
  assert.equal(titledIndex.tasks.length, 1);
  assert.equal(titledIndex.tasks[0][3], "Review compact board task index de…");
  assert.deepEqual(titledIndex.labelColumns, ["role"]);
  const titledFull = await run(
    titledTasksTool,
    { channel: "titled/journal", view: "full" },
    "idx-titled-full",
  );
  assert.equal(titledFull.tasks[0].id, titledTask.id);
  assert.equal(titledFull.tasks[0].labels.summary, "Review compact board task index design");

  const sparseIds: string[] = [];
  for (let i = 0; i < 120; i += 1) {
    const tag = `tag${String(i).padStart(3, "0")}`;
    const created = await benchClient.createTask("sparse/journal", {
      labels: i === 119 ? { [tag]: "one", tag000: "zero" } : { [tag]: "one" },
      text: `Sparse task ${i}`,
    });
    sparseIds.push(created.id);
  }
  const sparsePage = await run(benchTasks, { channel: "sparse/journal" }, "idx-sparse");
  assert.equal(sparsePage.tasks.length, 120);
  const sparseBytes = Buffer.byteLength(JSON.stringify(sparsePage), "utf8");
  assert.ok(
    sparseBytes < 16_384,
    `Expected 120 disjoint-label sparse rows < 16 KB, got ${sparseBytes} bytes`,
  );
  const decodeLabels = (
    cell: unknown,
    columns: readonly string[],
    strings: readonly string[],
  ): Record<string, string> => {
    const out: Record<string, string> = {};
    if (cell === null || cell === undefined) return out;
    const resolve = (val: unknown) => (typeof val === "number" ? strings[val]! : String(val));
    if (Array.isArray(cell)) {
      cell.forEach((val, idx) => {
        if (val !== null) out[columns[idx]!] = resolve(val);
      });
      return out;
    }
    for (const [colIdx, val] of Object.entries(cell as Record<string, unknown>)) {
      out[columns[Number(colIdx)]!] = resolve(val);
    }
    return out;
  };
  let sawSparseIndexZero = false;
  for (let i = 0; i < 120; i += 1) {
    const row = sparsePage.tasks[i];
    assert.equal(row[0], sparseIds[i]);
    const tag = `tag${String(i).padStart(3, "0")}`;
    const decoded = decodeLabels(row[9], sparsePage.labelColumns, sparsePage.strings);
    if (i === 119) {
      assert.ok(!Array.isArray(row[9]) && typeof row[9] === "object" && row[9] !== null);
      assert.ok(Object.hasOwn(row[9] as Record<string, unknown>, "0"));
      sawSparseIndexZero = true;
      assert.deepEqual(decoded, { [tag]: "one", tag000: "zero" });
    } else {
      assert.deepEqual(decoded, { [tag]: "one" });
    }
  }
  assert.equal(sawSparseIndexZero, true);

  const truncatedPage = summarizeTaskIndexPage(
    hostedId(0),
    [hostedSummaries[0]!],
    new Map([[hostedId(9999), "truncated"]]),
    true,
  );
  assert.equal(truncatedPage.truncatedNeeds, true);

  const protoPage = summarizeTaskIndexPage(
    hostedId(1),
    [
      {
        ...hostedSummaries[0]!,
        message: {
          ...hostedSummaries[0]!.message,
          id: hostedId(9001),
          labels: { constructor: "v1", toString: "s1" },
        },
      },
      {
        ...hostedSummaries[1]!,
        message: {
          ...hostedSummaries[1]!.message,
          id: hostedId(9002),
          labels: {},
        },
      },
    ],
    new Map(),
    false,
  );
  assert.deepEqual(protoPage.labelColumns, ["constructor", "toString"]);
  assert.deepEqual(protoPage.tasks[0][9], ["v1", "s1"]);
  assert.equal(protoPage.tasks[1][9], null);
  assert.deepEqual(JSON.parse(JSON.stringify(protoPage)), protoPage);
});

test("profile: null writes as the deployment principal with no profile", async () => {
  await startBoard();
  const root = await run(
    defineBoardPostTool(() => ({ profile: null })),
    { channel: "dev", text: "From deployment" },
    "p1",
  );
  assert.equal(root.author, "eve");
  const raw = await createBoardClient({ profile: null }).thread(root.id);
  assert.equal(raw.message.by.profile, null);
  assert.equal(raw.message.by.principal, EVE_PRINCIPAL);

  extension({ profile: null });
  try {
    assert.equal(extension.config.profile, null);
  } finally {
    extension({});
  }

  assert.throws(
    () =>
      extension({
        multiTenant: { session: () => null },
        profile: null,
      }),
    /Cannot combine `profile: null` with `multiTenant\.session`/u,
  );
  assert.throws(
    () =>
      extension({
        boards: { ops: { name: "ops", profile: null } },
        multiTenant: { session: () => null },
      }),
    /Cannot combine `profile: null` with `multiTenant\.session`/u,
  );
});

test("authorizeTool thread scope confines thread tools, blocks escapes, and fails closed for non-thread tools", async () => {
  const resolveDynamic = async (sentinel: unknown, auth: unknown = null) =>
    await (sentinel as Record<symbol, (ctx: unknown) => Promise<unknown>>)[
      Symbol.for("eve.dynamic")
    ]!({
      channel: { kind: "eve", metadata: {} },
      memo: async <T>(_key: unknown, fn: () => T | Promise<T>) => await fn(),
      session: { auth: { current: auth } },
      turn: { id: "turn-scope" },
    });

  await startBoard();
  const rootA = await run(
    defineBoardPostTool(settings),
    { channel: "dev", text: "Thread A" },
    "s1",
  );
  const rootB = await run(
    defineBoardPostTool(settings),
    { channel: "dev", text: "Thread B" },
    "s2",
  );
  const replyA = await run(
    defineBoardReplyTool(settings),
    { id: rootA.id, text: "First reply" },
    "s3",
  );

  extension({
    authorizeTool: ({ tool }) =>
      tool === "reply" ? { attachments: false, thread: rootA.id } : { thread: rootA.id },
    profile: "helper",
  });
  try {
    const threadScoped = new Set<string>(BOARD_THREAD_SCOPED_TOOL_NAMES);
    const resolvedTools = new Map<string, unknown>();
    for (const name of BOARD_TOOL_NAMES) {
      const mod = (await import(`../extension/tools/${name}.ts`)).default;
      const tool = await resolveDynamic(mod);
      if (threadScoped.has(name)) {
        assert.notEqual(tool, null, `${name} should be offered when thread-scoped`);
        resolvedTools.set(name, tool);
      } else {
        assert.equal(tool, null, `${name} must fail closed under thread scope`);
      }
    }

    const readTool = resolvedTools.get("read")!;
    const readDefault = await run(readTool, {}, "r1");
    assert.equal(readDefault.message.id, rootA.id);
    const readExplicit = await run(readTool, { after: replyA.id, id: rootA.id }, "r2");
    assert.equal(readExplicit.message.id, rootA.id);
    await assert.rejects(run(readTool, { id: rootB.id }, "r3"), /restricted to board thread/u);
    await assert.rejects(run(readTool, { channel: "dev" }, "r4"), /Channel reads are not allowed/u);
    await assert.rejects(
      run(readTool, { id: rootA.id, text: "Thread" }, "r5"),
      /Channel reads are not allowed/u,
    );
    await assert.rejects(
      run(readTool, { link: "https://slack.com/archives/C1/p1" }, "r6"),
      /Link reads are not allowed/u,
    );
    await assert.rejects(run(readTool, { board: "other", id: rootA.id }, "r7"), /scoped to board/u);

    const replyTool = resolvedTools.get("reply")!;
    const sentDefault = await run(replyTool, { text: "Progress" }, "rp1");
    assert.equal(sentDefault.re, rootA.id);
    const sentExplicit = await run(replyTool, { id: rootA.id, text: "Done" }, "rp2");
    assert.equal(sentExplicit.re, rootA.id);
    await assert.rejects(
      run(replyTool, { id: rootB.id, text: "Escape" }, "rp3"),
      /restricted to board thread/u,
    );
    await assert.rejects(
      run(replyTool, { attach: ["/workspace/after.png"], id: rootA.id, text: "Shot" }, "rp4"),
      /File attachments are not allowed/u,
    );
    await assert.rejects(
      run(replyTool, { board: "brd_other", id: rootA.id, text: "Escape" }, "rp5"),
      /scoped to board/u,
    );

    const reactTool = resolvedTools.get("react")!;
    await run(reactTool, { emoji: "eyes", id: rootA.id }, "rc1");
    await assert.rejects(
      run(reactTool, { emoji: "eyes", id: rootB.id }, "rc2"),
      /restricted to board thread/u,
    );
    await assert.rejects(
      run(reactTool, { board: "other", emoji: "eyes", id: rootA.id }, "rc3"),
      /scoped to board/u,
    );

    const noteTool = resolvedTools.get("note")!;
    const noted = await run(noteTool, { text: "Internal note" }, "n1");
    assert.equal(noted.re, rootA.id);
    await assert.rejects(
      run(noteTool, { id: rootB.id, text: "Escape" }, "n2"),
      /restricted to board thread/u,
    );

    const labelTool = resolvedTools.get("label")!;
    await run(labelTool, { id: rootA.id, set: { checked: "yes" } }, "l1");
    await assert.rejects(
      run(labelTool, { id: rootB.id, set: { checked: "yes" } }, "l2"),
      /restricted to board thread/u,
    );

    const scheduleTool = resolvedTools.get("schedule")!;
    const sched = await run(scheduleTool, { in: "5m", text: "Check again" }, "sc1");
    assert.equal(sched.re, rootA.id);
    await assert.rejects(
      run(scheduleTool, { id: rootB.id, in: "5m", text: "Escape" }, "sc2"),
      /restricted to board thread/u,
    );

    const schedulesTool = resolvedTools.get("schedules")!;
    const listed = await run(schedulesTool, {}, "scl1");
    assert.equal(listed.schedules.length, 1);
    await assert.rejects(
      run(schedulesTool, { channel: "dev" }, "scl2"),
      /Channel schedule queries are not allowed/u,
    );
    await assert.rejects(
      run(schedulesTool, { id: rootB.id }, "scl3"),
      /restricted to board thread/u,
    );
  } finally {
    extension({});
  }

  for (const invalid of [
    { thread: "" },
    { thread: " 1 " },
    { thread: "1 2" },
    { board: "", thread: rootA.id },
    { attachments: "no", thread: rootA.id },
  ]) {
    const gated = gateBoardTool(
      "reply",
      () => ({ authorizeTool: () => invalid as never }),
      (_ctx, scope) => defineBoardReplyTool(settings, scope),
    );
    assert.equal(await resolveDynamic(gated), null);
  }

  await startBoard();
  const rootOnB = await run(
    defineBoardPostTool(settings),
    { channel: "dev", text: "On board B" },
    "mb1",
  );
  const multi = () => ({
    boards: {
      alpha: { url: process.env.BOARD_URL! },
      beta: { url: "http://127.0.0.1:1" },
    },
    profile: "helper",
  });
  const scopedMultiRead = defineBoardReadTool(multi, { board: "alpha", thread: rootOnB.id });
  const alphaRead = await run(scopedMultiRead, { board: "alpha" }, "m1");
  assert.equal(alphaRead.message.id, rootOnB.id);
  await assert.rejects(
    run(scopedMultiRead, { board: "beta", id: rootOnB.id }, "m2"),
    /scoped to board "alpha", not "beta"/u,
  );
  await assert.rejects(
    run(scopedMultiRead, { board: "brd_other", id: rootOnB.id }, "m3"),
    /scoped to board "alpha", not "brd_other"/u,
  );

  const secretRoot = await run(
    defineBoardPostTool(settings),
    { channel: "restricted", text: "Restricted thread" },
    "sec1",
  );
  const seenChannels: (string | undefined)[] = [];
  const restrictedSchedule = defineBoardScheduleTool(() => ({
    authorizeClaim: ({ claimChannel }) => {
      seenChannels.push(claimChannel);
      return claimChannel === "dev";
    },
    profile: "helper",
  }));
  await assert.rejects(
    runTool(
      restrictedSchedule,
      { id: secretRoot.id, in: "5m", text: "Escape" },
      { callId: "sec2", metadata: { boardChannel: "dev", boardThread: rootOnB.id } },
    ),
    /not authorized to schedule/u,
  );
  const scopedRestrictedSchedule = defineBoardScheduleTool(
    () => ({
      authorizeClaim: ({ claimChannel }) => {
        seenChannels.push(claimChannel);
        return claimChannel === "dev";
      },
      profile: "helper",
    }),
    { thread: secretRoot.id },
  );
  await assert.rejects(
    runTool(
      scopedRestrictedSchedule,
      { in: "5m", text: "Escape" },
      { callId: "sec3", metadata: { boardChannel: "dev", boardThread: rootOnB.id } },
    ),
    /not authorized to schedule/u,
  );
  assert.deepEqual(seenChannels, ["restricted", "restricted"]);
});

test("download saves thread attachments into the sandbox, enforces exclusive defaults, and honors thread scope", async () => {
  await startBoard();
  const rootA = await run(
    defineBoardPostTool(settings),
    { channel: "dev", text: "See screenshots" },
    "dl1",
  );
  const rootB = await run(
    defineBoardPostTool(settings),
    { channel: "dev", text: "Other thread" },
    "dl2",
  );
  const sandboxFiles = new Map<string, Uint8Array>([
    ["/workspace/after.png", new Uint8Array([137, 80, 78, 71])],
    ["/workspace/log.txt", new Uint8Array([104, 105])],
  ]);
  const runWithFiles = (tool: unknown, input: unknown, callId: string, metadata: unknown = {}) =>
    runTool(tool, input, { callId, files: sandboxFiles, metadata });

  await runWithFiles(
    defineBoardReplyTool(settings),
    { attach: ["/workspace/after.png"], id: rootA.id, text: "First" },
    "dl3",
  );

  const downloadTool = defineBoardDownloadTool(settings);
  const single = await runWithFiles(downloadTool, {}, "dl4", { boardThread: rootA.id });
  assert.deepEqual(single, { bytes: 4, name: "after.png", path: "files/after.png" });
  assert.deepEqual(sandboxFiles.get("files/after.png"), Buffer.from([137, 80, 78, 71]));

  await assert.rejects(
    runWithFiles(downloadTool, { id: rootA.id }, "dl5"),
    /already exists in the sandbox/u,
  );
  const overwritten = await runWithFiles(
    downloadTool,
    { id: rootA.id, path: "/tmp/out.png" },
    "dl6",
  );
  assert.equal(overwritten.path, "/tmp/out.png");
  assert.deepEqual(sandboxFiles.get("/tmp/out.png"), Buffer.from([137, 80, 78, 71]));

  await runWithFiles(
    defineBoardReplyTool(settings),
    { attach: ["/workspace/log.txt"], id: rootA.id, text: "Second" },
    "dl7",
  );
  await assert.rejects(
    runWithFiles(downloadTool, { id: rootA.id }, "dl8"),
    /Multiple attachments.*after\.png, log\.txt/u,
  );
  const named = await runWithFiles(downloadTool, { filename: "log.txt", id: rootA.id }, "dl9");
  assert.deepEqual(named, { bytes: 2, name: "log.txt", path: "files/log.txt" });
  assert.deepEqual(sandboxFiles.get("files/log.txt"), Buffer.from([104, 105]));
  await assert.rejects(
    runWithFiles(downloadTool, { filename: "missing.txt", id: rootA.id }, "dl10"),
    /No attachment named "missing\.txt"/u,
  );
  await assert.rejects(
    runWithFiles(downloadTool, { id: rootB.id }, "dl11"),
    /No attachments found/u,
  );

  const scopedDownload = defineBoardDownloadTool(settings, { thread: rootA.id });
  const scopedOk = await runWithFiles(
    scopedDownload,
    { filename: "log.txt", path: "/tmp/scoped-log.txt" },
    "dl12",
  );
  assert.equal(scopedOk.bytes, 2);
  await assert.rejects(
    runWithFiles(scopedDownload, { id: rootB.id }, "dl13"),
    /restricted to board thread/u,
  );
  await assert.rejects(
    runWithFiles(scopedDownload, { board: "other", id: rootA.id }, "dl14"),
    /scoped to board/u,
  );

  const noAttachDownload = defineBoardDownloadTool(settings, {
    attachments: false,
    thread: rootA.id,
  });
  await assert.rejects(
    runWithFiles(noAttachDownload, { filename: "log.txt" }, "dl15"),
    /File attachments are not allowed/u,
  );

  const raceFiles = new Map<string, Uint8Array>();
  let releaseFirstWrite: (() => void) | undefined;
  let readBinaryCalls = 0;
  const raceSandbox = {
    readBinaryFile: async () => {
      readBinaryCalls += 1;
      throw new Error("should not buffer existing files via readBinaryFile");
    },
    readFile: async ({ path }: { path: string }) => {
      const existing = raceFiles.get(path);
      if (existing === undefined) return null;
      return new ReadableStream<Uint8Array>({
        pull() {
          throw new Error("should cancel existence check without pulling bytes");
        },
      });
    },
    writeBinaryFile: async ({ content, path }: { content: Uint8Array; path: string }) => {
      if (releaseFirstWrite === undefined) {
        await new Promise<void>((resolve) => {
          releaseFirstWrite = resolve;
        });
      }
      raceFiles.set(path, content);
    },
  };
  const runRace = (callId: string) =>
    (downloadTool as { execute: (input: unknown, ctx: unknown) => Promise<unknown> }).execute(
      { filename: "log.txt", id: rootA.id },
      {
        abortSignal: new AbortController().signal,
        callId,
        channel: { kind: "channel:board__board", metadata: {} },
        getSandbox: async () => raceSandbox,
        session: { auth: { current: null, initiator: null }, id: "race-session" },
      },
    );
  const first = runRace("dl-race-1");
  while (releaseFirstWrite === undefined) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await assert.rejects(runRace("dl-race-2"), /already exists in the sandbox/u);
  releaseFirstWrite();
  await first;
  await assert.rejects(runRace("dl-race-3"), /already exists in the sandbox/u);
  assert.equal(readBinaryCalls, 0);
  assert.deepEqual(raceFiles.get("files/log.txt"), Buffer.from([104, 105]));
});

test("schedule supports channel-targeted posts with can, watchChannel, authorizeClaim, and thread-scope enforcement", async () => {
  await startBoard();
  const seenChannels: (string | undefined)[] = [];
  const channelSchedule = defineBoardScheduleTool(() => ({
    authorizeClaim: ({ claimChannel }) => {
      seenChannels.push(claimChannel);
      return claimChannel === "ops/digest";
    },
    can: { "ops/": ["read", "post"] },
    profile: "helper",
  }));

  const created = await run(
    channelSchedule,
    { channel: "ops/digest", in: "10m", text: "Daily digest" },
    "cs1",
  );
  assert.equal(created.channel, "ops/digest");
  assert.equal(created.re, null);
  assert.ok(created.next);
  assert.deepEqual(seenChannels, ["ops/digest"]);

  await assert.rejects(
    run(channelSchedule, { channel: "ops/digest", id: "1", in: "10m", text: "Both" }, "cs2"),
    /Pass either `id` or `channel`, not both/u,
  );
  await assert.rejects(
    run(channelSchedule, { channel: "ops/", in: "10m", text: "Subtree" }, "cs3"),
    /isn't a single board channel/u,
  );
  await assert.rejects(
    run(channelSchedule, { channel: "eve-config/watches", in: "10m", text: "Watch" }, "cs4"),
    /where watch instructions are kept/u,
  );
  await assert.rejects(
    run(channelSchedule, { channel: "other", in: "10m", text: "Outside can" }, "cs5"),
    /may not post in "other"/u,
  );
  await assert.rejects(
    run(channelSchedule, { channel: "ops/private", in: "10m", text: "Denied by callback" }, "cs6"),
    /not authorized to schedule/u,
  );

  const scopedSchedule = defineBoardScheduleTool(settings, { thread: "1" });
  await assert.rejects(
    run(scopedSchedule, { channel: "ops/digest", in: "10m", text: "Escape" }, "cs7"),
    /Channel schedules are not allowed/u,
  );
});
