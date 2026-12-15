import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { emptySessionView, foldEvents, type ReceivedEvent } from "eve/events";
import { config } from "./fixtures.js";
import type { FrictionReport } from "../../extension/lib/friction-types.js";

const monday = Date.parse("2026-11-16T00:00:00Z");
const day = 86_400_000;
const week = monday / 1000;
const now = monday + 8 * day;
const policy = {
  include: () => true,
  authorize: () => true,
  fileTool: "send_file",
};
let settings = config();
let state: unknown;
const marks = new Map<number, Set<string>>();
const snapshots = new Map<string, FrictionReport>();
mock.module("eve/context", {
  exports: {
    defineState: (_name: string, init: () => unknown) => {
      state = init();
      return {
        get: () => state,
        update: (apply: (old: unknown) => unknown) => {
          state = apply(state);
        },
      };
    },
  },
});
mock.module("../../extension/extension.js", {
  exports: {
    default: {
      get config() {
        return settings;
      },
    },
  },
});
mock.module("../../extension/lib/store.js", {
  exports: {
    storageBackend: () => "postgres",
    store: () => ({
      async observeMany() {},
      async observe() {},
      async put() {},
      async purge() {},
      async get(key: string) {
        return snapshots.get(key) ?? null;
      },
      async markFriction(start: number, values: string[]) {
        if (!marks.has(start)) marks.set(start, new Set());
        for (const item of values) marks.get(start)!.add(item);
      },
      async frictionMarks(start: number) {
        return [...(marks.get(start) ?? [])];
      },
      async sealFriction(report: FrictionReport) {
        snapshots.set(`friction:${report.window.from}`, report);
        return report;
      },
    }),
  },
});
const hook = (await import("../../extension/hooks/observe.js")).default;
const status = (await import("../../extension/tools/status.js")).default;
const feedback = (await import("../../extension/tools/feedback.js")).default;
const { frictionFindings } = await import("../../extension/lib/friction.js");

beforeEach(() => {
  settings = config({ telemetry: { friction: policy } });
  marks.clear();
  snapshots.clear();
});

function context(id: string) {
  const caller = { authenticator: "basic", principalType: "user", principalId: id, attributes: {} };
  return {
    session: {
      id: `session-${id}`,
      auth: { current: caller, initiator: caller },
      turn: { id: "turn" },
    },
    conversation: {
      environment: "production",
      audience: "private",
      channel: { kind: "channel:slack" },
      space: { id: "slack:T1:D1", type: "direct", visibility: "private" },
    },
  };
}

async function read(ctx = context("owner")) {
  const output = await status.execute!({ friction: true }, ctx as never);
  assert.ok(output && "friction" in output && output.friction);
  return output.friction;
}

async function answer(
  id: number,
  text: string,
  options: {
    unlinked?: boolean;
    nextWeek?: boolean;
    followUp?: boolean;
    other?: boolean;
    uploads?: boolean[];
    web?: boolean;
  } = {},
) {
  const user = `person-${id}`;
  const ctx = context(user);
  const date = new Date(monday + (options.nextWeek ? 7 * day : 0) + (id % 7) * day + 1000);
  const turnId = options.followUp ? "follow-up" : "turn";
  ctx.session.turn.id = turnId;
  const messages = [user, ...(options.other ? ["second-caller"] : [])];
  const events = [
    { type: "session.started", data: {} },
    ...messages.map((id, i) => ({
      type: "delivery.admitted",
      data: { deliveryId: `d${i}`, principal: { type: "user", id }, source: { channel: "chat" } },
    })),
    { type: "turn.started", data: { turnId, cause: { deliveryId: "d0" }, follows: null } },
    ...messages.map((_, i) => ({
      type: "delivery.consumed",
      data: { deliveryId: `d${i}`, turnId, parts: [{ kind: "text", text: "PRIVATE INPUT" }] },
    })),
    ...(options.uploads ?? []).flatMap((success, i) => [
      {
        type: "call.requested",
        data: {
          callId: `c${i}`,
          owner: { turnId },
          capability: { kind: "tool", name: "send_file" },
        },
      },
      { type: "call.started", data: { callId: `c${i}` } },
      {
        type: "call.settled",
        data: {
          callId: `c${i}`,
          outcome: "completed",
          output: { success, details: "PRIVATE OUTPUT" },
        },
      },
    ]),
    {
      type: "content.completed",
      scope: { turnId },
      data: { partId: "part", kind: "text", phase: "reply", value: text },
    },
    { type: "turn.settled", data: { turnId, outcome: "completed", reply: ["part"] } },
  ];
  const view = foldEvents(
    emptySessionView(),
    events.map((event, line) => ({
      ...event,
      meta: { position: { line, index: 0 }, at: date.toISOString(), endOfLine: true },
    })) as ReceivedEvent[],
  );
  if (!options.followUp)
    state = { current: null, previous: null, currentTargets: [], previousTargets: [] };
  await hook.events!["turn.started"]!({ data: { turnId } } as never, ctx as never);
  if (options.unlinked)
    await feedback.execute!(
      {
        target: "agent",
        kind: "correction",
        confidence: 1,
        answer: "previous",
        issue: "wrong_scope",
        repair: { symptom: "repeat_request", stage: "handoff" },
      },
      ctx as never,
    );
  const conversation = options.web
    ? { ...ctx.conversation, channel: { kind: "http" }, space: undefined }
    : ctx.conversation;
  await hook.events!["turn.settled"]!(
    events.at(-1) as never,
    { ...ctx, conversation, view, now: date, occurrence: { idempotencyKey: "unique" } } as never,
  );
}

test("weekly status counts people once across surfaces and releases only the three most widespread problems", async (t) => {
  t.mock.method(Date, "now", () => monday + day);
  settings = config({
    telemetry: {
      friction: {
        ...policy,
        classify: ({ reply }: { reply: string }) => {
          if (reply === "a") return { issue: "asked_again" };
          if (reply === "b") return { issue: "wrong_format" };
          return { issue: "PRIVATE", pattern: "PRIVATE" };
        },
      },
    },
  });
  for (let i = 0; i < 25; i++) await answer(i, "PRIVATE");
  for (let i = 0; i < 9; i++) await answer(i, "Please DM me to continue.");
  await answer(9, "I can only help with that in a 1:1 Slack DM.");
  await answer(10, "You do not need to DM me.");
  for (let i = 0; i < 8; i++) await answer(i, "I attached the file.", { uploads: [false] });
  for (let i = 0; i < 6; i++) await answer(i, "a", { web: true });
  for (let i = 0; i < 5; i++) await answer(i, "b", { unlinked: true });
  await answer(0, "a");
  for (let i = 0; i < 30; i++) await answer(0, "b");
  await answer(12, "File attached.", { uploads: [false, true] });
  await answer(13, "File attached.");
  await answer(14, "DM me.", { web: true });
  assert.doesNotMatch(
    JSON.stringify([...marks.get(week)!]),
    /PRIVATE|person-|attached|DM me|session-/,
  );
  t.mock.method(Date, "now", () => now);
  const result = await read();
  assert.equal(result.status, "ready");
  assert.equal(result.people, 25);
  assert.deepEqual(
    result.top.map((r) => [r.issue, r.people, r.percent]),
    [
      ["redundant_dm_redirect", 10, 40],
      ["false_delivery", 8, 32],
      ["asked_again", 6, 24],
    ],
  );
  assert.deepEqual(result.discovery, [{ pattern: "repeat_request:handoff", people: 5 }]);
  assert.deepEqual(
    result.unlinked.map((r) => [r.issue, r.people]),
    [["wrong_scope", 5]],
  );
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|person-|[a-f0-9]{32}/);
  marks.clear();
  assert.deepEqual(await read(), result);
  assert.deepEqual(await frictionFindings(settings), []);
  settings = config({
    telemetry: { friction: { ...policy, shareWithCycles: ["false_delivery", "wrong_scope"] } },
  });
  const findings = await frictionFindings(settings);
  assert.deepEqual(
    findings.map((f) => [f.target, f.count, f.samples, f.principals]),
    [["friction:false_delivery", 8, 25, 8]],
  );
});

test("ordinary follow-ups do not carry a correction or its repair pattern into the next week", async (t) => {
  let clock = monday;
  t.mock.method(Date, "now", () => clock);
  for (let i = 0; i < 20; i++) {
    clock = monday + (i % 7) * day + 1000;
    await answer(i, "Thanks for the feedback.", { unlinked: i < 5 });
    clock += 7 * day;
    await answer(i, "All set.", { followUp: true, nextWeek: true });
  }
  clock = now;
  const first = await read();
  assert.equal(first.status, "ready");
  assert.equal(first.unlinked[0]?.people, 5);
  assert.equal(first.discovery[0]?.people, 5);
  clock += 7 * day;
  const next = await read();
  assert.equal(next.status, "ready");
  assert.equal(next.people, 20);
  assert.deepEqual(next.top, []);
  assert.deepEqual(next.unlinked, []);
  assert.deepEqual(next.discovery, []);
});

test("disabled, declined and mixed-author chats never reach the classifier; scopes rotate weekly", async (t) => {
  let seen = 0;
  t.mock.method(Date, "now", () => monday + day);
  settings = config();
  await answer(1, "DM me.");
  const classify = () => {
    seen++;
    return undefined;
  };
  settings = config({ telemetry: { friction: { ...policy, classify, include: () => false } } });
  await answer(2, "DM me.");
  settings = config({ telemetry: { friction: { ...policy, classify } } });
  await answer(3, "DM me.", { other: true });
  assert.equal(seen, 0);
  assert.equal(marks.size, 0);
  await answer(1, "DM me.");
  const first = [...marks.get(week)!].filter((s) => s.includes("."));
  assert.equal(first.length, 2);
  assert.notEqual(first[0].split(".")[1], first[1].split(".")[1]);
  t.mock.method(Date, "now", () => now);
  await answer(1, "DM me.");
  assert.equal(marks.size, 1);
  await answer(1, "DM me.", { nextWeek: true });
  const next = marks.get(week + 604800)!;
  assert.ok(next);
  assert.ok(first.every((m) => !next.has(m)));
});

test("small cohorts, rare signals, near-unanimous signals and incomplete weeks stay private", async (t) => {
  t.mock.method(Date, "now", () => monday + day);
  for (let i = 0; i < 19; i++) await answer(i, "DM me.");
  t.mock.method(Date, "now", () => now);
  assert.equal((await read()).status, "withheld");
  snapshots.clear();
  t.mock.method(Date, "now", () => monday + day);
  for (let i = 19; i < 23; i++) await answer(i, "File attached.", { uploads: [false] });
  t.mock.method(Date, "now", () => now);
  const result = await read();
  assert.equal(result.status, "ready");
  assert.deepEqual(result.top, []);
  snapshots.clear();
  marks.get(week)!.add("gap");
  assert.equal((await read()).status, "unavailable");
  marks.get(week)!.delete("gap");
  marks.get(week)!.delete("day-6");
  assert.equal((await read()).status, "unavailable");
});

test("friction needs both permissions even where ordinary status is shared", async () => {
  await assert.rejects(read(context("other")), /owner/);
  settings = config({
    authorize: () => true,
    telemetry: { friction: { ...policy, authorize: () => false } },
  });
  await assert.rejects(read(), /separate authorization/);
  settings = config({ authorize: () => true, telemetry: { friction: policy } });
  const room = context("owner");
  room.conversation.space.type = "shared";
  await assert.rejects(read(room), /private conversation/);
});

test("a failed local detector does not break the turn or publish a partial week", async (t) => {
  t.mock.method(Date, "now", () => monday + day);
  for (let i = 0; i < 20; i++) await answer(i, "All set.");
  settings = config({
    telemetry: {
      friction: {
        ...policy,
        classify: () => {
          throw new Error("PRIVATE INPUT");
        },
      },
    },
  });
  await answer(25, "PRIVATE INPUT");
  t.mock.method(Date, "now", () => now);
  const result = await read();
  assert.deepEqual(result, { status: "unavailable", window: { from: week, to: week + 604800 } });
});
