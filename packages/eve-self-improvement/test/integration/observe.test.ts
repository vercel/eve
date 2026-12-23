import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { emptySessionView, foldEvents, type ReceivedEvent } from "eve/events";
import type { SessionAuth } from "eve/context";
import { config } from "./fixtures.js";
import type { Observation } from "../../extension/lib/types.js";

const c = config();
let activeConfig = c;
const samples: Observation[] = [];
let observeAttempts = 0;
let storageFailure: Error | undefined;
let observeGate: ((sample: Observation) => Promise<void>) | undefined;
const failIds = new Set<string>();
let scope = {
  current: "turn",
  previous: null,
  currentTargets: [] as string[],
  previousTargets: [] as string[],
};
mock.module("eve/context", {
  exports: {
    defineState: () => ({
      get: () => scope,
      update: (update: (value: typeof scope) => typeof scope) => {
        scope = update(scope);
      },
    }),
  },
});
mock.module("../../extension/extension.js", {
  exports: {
    default: {
      get config() {
        return activeConfig;
      },
    },
  },
});
let purgeScope = "observe-fixture";
let purgeGate: (() => Promise<void>) | undefined;
const purges: string[] = [];
const purgeRecords = new Map<string, unknown>();
async function writeBatch(values: readonly Observation[]) {
  observeAttempts++;
  if (observeGate) await observeGate(values[0]!);
  if (storageFailure) throw storageFailure;
  const failing = values.find((value) => failIds.has(value.id));
  if (failing) throw new Error(`transient failure for ${failing.id}`);
  samples.push(...values);
}
mock.module("../../extension/lib/store.js", {
  exports: {
    storageBackend: () => "postgres",
    store: () => ({
      scope: purgeScope,
      async get(key: string) {
        return purgeRecords.get(`${purgeScope}:${key}`) ?? null;
      },
      async put(key: string, value: unknown) {
        purgeRecords.set(`${purgeScope}:${key}`, value);
      },
      async purge() {
        if (purgeGate) await purgeGate();
        purges.push(purgeScope);
        return 0;
      },
      async observe(sample: Observation) {
        await writeBatch([sample]);
      },
      observeMany: writeBatch,
    }),
  },
});
const requests: {
  state: unknown;
  providerOptions: unknown;
  maxRetries: number;
  signal: AbortSignal;
}[] = [];
let choice = "ignored_constraint";
let followUpChoices: Record<string, { type: "choice"; choice: string }> = {};
mock.module("eve/ai", {
  exports: {
    decide: async (input: (typeof requests)[number]) => {
      requests.push(input);
      if (choice === "hang") return new Promise(() => {});
      if (choice === "throw") throw new Error("PRIVATE provider error");
      return { answers: { pattern: { choice }, ...followUpChoices } };
    },
  },
});
const hook = (await import("../../extension/hooks/observe.js")).default;
const { pseudonym } = await import("../../extension/lib/observe.js");
const facts = [
  { type: "session.started", data: {} },
  {
    type: "turn.started",
    data: { turnId: "turn", cause: { deliveryId: "delivery" }, follows: null },
  },
  {
    type: "call.requested",
    data: {
      callId: "call",
      owner: { turnId: "turn" },
      capability: { kind: "tool", name: "search" },
    },
  },
  { type: "call.started", data: { callId: "call" } },
  { type: "call.settled", data: { callId: "call", outcome: "completed", output: {} } },
  { type: "turn.settled", data: { turnId: "turn", outcome: "completed" } },
];
const view = foldEvents(
  emptySessionView(),
  facts.map((fact, line) => ({
    ...fact,
    meta: { position: { line, index: 0 }, at: "2026-11-20T00:00:00Z", endOfLine: true },
  })) as ReceivedEvent[],
);
async function record(session: string, auth: SessionAuth["current"]) {
  const ctx = {
    view,
    now: new Date("2026-11-20T00:00:00Z"),
    session: { id: session, auth: { current: auth } },
    occurrence: { idempotencyKey: "tool" },
  };
  await hook.events!["call.settled"]!(
    { data: { callId: "call", outcome: "completed" } } as never,
    ctx as never,
  );
  await hook.events!["turn.settled"]!(
    { data: { turnId: "turn", outcome: "completed" } } as never,
    { ...ctx, occurrence: { idempotencyKey: "turn" } } as never,
  );
}

test("observation hooks scope anonymous identities per session and preserve authenticated identities", async () => {
  samples.length = 0;
  await record("anonymous-one", null);
  await record("anonymous-two", null);
  const owner = {
    authenticator: "basic",
    principalId: "owner",
    principalType: "user",
    attributes: {},
  };
  await record("owner-one", owner);
  await record("owner-two", owner);
  assert.equal(samples.length, 8);
  for (const kind of ["tool", "turn"] as const) {
    const [first, second, sameOwner, otherSession] = samples.filter(
      (sample) => sample.kind === kind,
    );
    assert.notEqual(first.principal, second.principal);
    assert.equal(sameOwner.principal, otherSession.principal);
    assert.equal(sameOwner.principal, pseudonym(c, "basic:owner"));
    assert.notEqual(first.principal, sameOwner.principal);
    assert.equal(first.target, kind === "tool" ? "search" : "agent");
    assert.equal(first.outcome, "completed");
    assert.ok(!JSON.stringify(samples).includes("anonymous-one"));
  }
  assert.equal(samples[0].principal, samples[1].principal);
});

test("telemetry failures warn once without exposing provider details or interrupting user turns", async (t) => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args);
  });
  storageFailure = new Error("PRIVATE_TOKEN https://storage.example.com/private-data");
  try {
    await record("failed-one", null);
    await record("failed-two", null);
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0][0]), /private storage.*HMAC/);
    assert.ok(!JSON.stringify(warnings).includes("PRIVATE_TOKEN"));
    assert.ok(!JSON.stringify(warnings).includes("storage.example.com"));
  } finally {
    storageFailure = undefined;
  }
});

test("call.settled buffers tool observations and flushes them on turn.paused and turn.settled", async () => {
  samples.length = 0;
  const ctx = {
    view,
    now: new Date("2026-11-20T00:00:00Z"),
    session: { id: "buffered-session", auth: { current: null } },
    occurrence: { idempotencyKey: "tool-1" },
  };
  await hook.events!["call.settled"]!(
    { data: { callId: "call", outcome: "completed" } } as never,
    ctx as never,
  );
  await hook.events!["call.settled"]!(
    { data: { callId: "call", outcome: "completed" } } as never,
    { ...ctx, occurrence: { idempotencyKey: "tool-2" } } as never,
  );
  assert.equal(samples.length, 0);

  await hook.events!["turn.paused"]!(
    { data: { turnId: "turn" } } as never,
    { ...ctx, occurrence: { idempotencyKey: "pause" } } as never,
  );
  assert.equal(samples.length, 2);
  assert.deepEqual(
    samples.map((sample) => sample.kind),
    ["tool", "tool"],
  );

  await hook.events!["call.settled"]!(
    { data: { callId: "call", outcome: "completed" } } as never,
    { ...ctx, occurrence: { idempotencyKey: "tool-3" } } as never,
  );
  assert.equal(samples.length, 2);

  await hook.events!["turn.settled"]!(
    { data: { turnId: "turn", outcome: "completed" } } as never,
    { ...ctx, occurrence: { idempotencyKey: "turn-end" } } as never,
  );
  assert.equal(samples.length, 4);
  assert.deepEqual(
    samples.slice(2).map((sample) => sample.kind),
    ["tool", "turn"],
  );
});

test("non-completed tool outcomes flush immediately instead of buffering", async () => {
  samples.length = 0;
  const ctx = {
    view,
    now: new Date("2026-11-20T00:00:00Z"),
    session: { id: "failed-tool-session", auth: { current: null } },
    occurrence: { idempotencyKey: "tool-fail" },
  };
  await hook.events!["call.settled"]!(
    { data: { callId: "call", outcome: "failed" } } as never,
    ctx as never,
  );
  assert.equal(samples.length, 1);
  assert.equal(samples[0].outcome, "failed");
});

test("turn.started preserves buffered observations, >8 observations span batches, and 200 auto-flushes", async () => {
  samples.length = 0;
  scope = {
    current: "turn",
    previous: null,
    currentTargets: [],
    previousTargets: [],
    pendingObservations: [],
  } as typeof scope;
  const baseCtx = {
    view,
    now: new Date("2026-11-20T00:00:00Z"),
    session: { id: "batch-session", auth: { current: null } },
  };
  for (let i = 0; i < 10; i++) {
    await hook.events!["call.settled"]!(
      { data: { callId: "call", outcome: "completed" } } as never,
      { ...baseCtx, occurrence: { idempotencyKey: `k-${i}` } } as never,
    );
  }
  await hook.events!["turn.started"]!({ data: { turnId: "turn-2" } } as never, baseCtx as never);
  assert.equal(samples.length, 0);

  await hook.events!["turn.paused"]!(
    { data: { turnId: "turn-2" } } as never,
    { ...baseCtx, occurrence: { idempotencyKey: "pause-2" } } as never,
  );
  assert.equal(samples.length, 10);

  samples.length = 0;
  for (let i = 0; i < 200; i++) {
    await hook.events!["call.settled"]!(
      { data: { callId: "call", outcome: "completed" } } as never,
      { ...baseCtx, occurrence: { idempotencyKey: `cap-${i}` } } as never,
    );
  }
  assert.equal(samples.length, 200);
});

test("observeBatch writes a whole flush in one storage call and reports it as one unit", async () => {
  const { observeBatch } = await import("../../extension/lib/observe.js");
  const batch: Observation[] = Array.from({ length: 16 }, (_, i) => ({
    at: 1000 + i,
    id: `obs-${i}`,
    kind: "tool",
    outcome: "completed",
    principal: "p",
    session: "s",
    target: "search",
    turn: "t",
  }));

  samples.length = 0;
  observeAttempts = 0;
  assert.deepEqual(await observeBatch(c, batch), { status: "ok", unwritten: 0 });
  assert.equal(observeAttempts, 1);
  assert.equal(samples.length, 16);

  samples.length = 0;
  observeAttempts = 0;
  storageFailure = new Error("outage");
  try {
    assert.deepEqual(await observeBatch(c, batch), { status: "failed", unwritten: 16 });
    assert.equal(observeAttempts, 1);
    assert.equal(samples.length, 0);
  } finally {
    storageFailure = undefined;
  }

  samples.length = 0;
  observeAttempts = 0;
  const abort = new AbortController();
  abort.abort();
  assert.deepEqual(await observeBatch(c, batch, { signal: abort.signal }), {
    status: "aborted",
    unwritten: 16,
  });
  assert.equal(samples.length, 0);

  samples.length = 0;
  observeAttempts = 0;
  const inFlightAbort = new AbortController();
  let releaseHung!: () => void;
  const hungPromise = new Promise<void>((resolve) => {
    releaseHung = resolve;
  });
  observeGate = () => hungPromise;
  try {
    const flushing = observeBatch(c, batch.slice(0, 2), { signal: inFlightAbort.signal });
    await Promise.resolve();
    inFlightAbort.abort();
    assert.deepEqual(await flushing, { status: "aborted", unwritten: 2 });
    assert.equal(observeAttempts, 1);
  } finally {
    observeGate = undefined;
    releaseHung();
    await Promise.resolve();
    await Promise.resolve();
  }
});

test("interrupted call.settled writes immediately even when occurrence.abortSignal is already aborted without warning", async (t) => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args);
  });
  samples.length = 0;
  const abort = new AbortController();
  abort.abort();
  const ctx = {
    view,
    now: new Date("2026-11-20T00:00:00Z"),
    session: { id: "interrupted-session", auth: { current: null } },
    occurrence: { abortSignal: abort.signal, idempotencyKey: "interrupted-tool" },
  };
  await hook.events!["call.settled"]!(
    { data: { callId: "call", outcome: "interrupted" } } as never,
    ctx as never,
  );
  assert.equal(samples.length, 1);
  assert.equal(samples[0].outcome, "interrupted");
  assert.equal(warnings.length, 0);
});

test("turn.settled logs a timeout warning once with unwritten count instead of spamming or failing silently", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  });
  const timeoutAbort = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timeoutAbort.signal);

  samples.length = 0;
  scope = {
    current: "turn",
    previous: null,
    currentTargets: [],
    previousTargets: [],
  };
  const ctx = {
    view,
    now: new Date("2026-11-20T00:00:00Z"),
    session: { id: "timeout-session", auth: { current: null } },
    occurrence: { idempotencyKey: "timeout-call-1" },
  };
  await hook.events!["call.settled"]!(
    { data: { callId: "call", outcome: "completed" } } as never,
    ctx as never,
  );
  assert.equal((scope as { pendingObservations?: Observation[] }).pendingObservations?.length, 1);

  let releaseHung!: () => void;
  const hungPromise = new Promise<void>((resolve) => {
    releaseHung = resolve;
  });
  observeGate = () => hungPromise;
  try {
    const settling = hook.events!["turn.settled"]!(
      { data: { turnId: "turn", outcome: "completed" } } as never,
      { ...ctx, occurrence: { idempotencyKey: "timeout-turn" } } as never,
    );
    await Promise.resolve();
    timeoutAbort.abort();
    await settling;
    assert.equal((scope as { pendingObservations?: Observation[] }).pendingObservations?.length, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /timed out; 2 observation\(s\) were not written/);

    await hook.events!["turn.settled"]!(
      { data: { turnId: "turn", outcome: "completed" } } as never,
      { ...ctx, occurrence: { idempotencyKey: "timeout-turn-2" } } as never,
    );
    assert.equal(warnings.length, 1);
  } finally {
    observeGate = undefined;
    releaseHung();
    await Promise.resolve();
    await Promise.resolve();
  }
});

test("call.settled still updates currentTargets when pseudonymization fails", async () => {
  samples.length = 0;
  scope = {
    current: "turn",
    previous: null,
    currentTargets: [],
    previousTargets: [],
    pendingObservations: [],
  } as typeof scope;
  activeConfig = config({ hmacSecret: () => "" });
  try {
    const ctx = {
      view,
      now: new Date("2026-11-20T00:00:00Z"),
      session: { id: "missing-hmac", auth: { current: null } },
      occurrence: { idempotencyKey: "tool-no-hmac" },
    };
    await hook.events!["call.settled"]!(
      { data: { callId: "call", outcome: "completed" } } as never,
      ctx as never,
    );
    assert.deepEqual(scope.currentTargets, ["search"]);
    assert.equal(samples.length, 0);
  } finally {
    activeConfig = c;
  }
});

test("call.settled records delegated subagent targets for observations and explicit feedback", async () => {
  samples.length = 0;
  scope = {
    current: "turn",
    previous: null,
    currentTargets: [],
    previousTargets: [],
    pendingObservations: [],
  } as typeof scope;
  const agentView = foldEvents(
    emptySessionView(),
    [
      { type: "session.started", data: {} },
      {
        type: "turn.started",
        data: { turnId: "turn", cause: { deliveryId: "delivery" }, follows: null },
      },
      {
        type: "call.requested",
        data: {
          callId: "agent-call",
          owner: { turnId: "turn" },
          capability: { kind: "agent", name: "analyst" },
        },
      },
      { type: "call.started", data: { callId: "agent-call" } },
      { type: "call.settled", data: { callId: "agent-call", outcome: "failed", output: {} } },
    ].map((fact, line) => ({
      ...fact,
      meta: { position: { line, index: 0 }, at: "2026-11-20T00:00:00Z", endOfLine: true },
    })) as ReceivedEvent[],
  );
  await hook.events!["call.settled"]!(
    { data: { callId: "agent-call", outcome: "failed" } } as never,
    {
      view: agentView,
      now: new Date("2026-11-20T00:00:00Z"),
      session: { id: "agent-session", auth: { current: null } },
      occurrence: { idempotencyKey: "agent-fail" },
    } as never,
  );
  assert.equal(scope.currentTargets.length, 1);
  assert.deepEqual(scope.currentTargets, ["analyst"]);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].target, "analyst");
  assert.equal(samples[0].outcome, "failed");
  assert.equal(samples[0].attributes?.errorTextMissing, true);
});

test("observation hooks skip recording on non-production Vercel deployments", async () => {
  samples.length = 0;
  const previousEnv = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV = "preview";
  try {
    await record("preview-session", null);
    assert.equal(samples.length, 0);
  } finally {
    if (previousEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previousEnv;
  }
});

function viewWith(settled: Record<string, unknown>, name = "git__gh", input?: unknown) {
  return foldEvents(
    emptySessionView(),
    [
      { type: "session.started", data: {} },
      {
        type: "turn.started",
        data: { turnId: "turn", cause: { deliveryId: "delivery" }, follows: null },
      },
      {
        type: "call.requested",
        data: {
          callId: "rich",
          owner: { turnId: "turn" },
          capability: { kind: "tool", name },
          ...(input !== undefined && { input }),
        },
      },
      { type: "call.started", data: { callId: "rich" } },
      { type: "call.settled", data: { callId: "rich", ...settled } },
    ].map((fact, line) => ({
      ...fact,
      meta: { position: { line, index: 0 }, at: "2026-11-20T00:00:00Z", endOfLine: true },
    })) as ReceivedEvent[],
  );
}

async function settle(
  view: ReturnType<typeof viewWith>,
  outcome: string,
  session: Record<string, unknown> = { id: "rich-session", auth: { current: null } },
  key = "rich",
) {
  await hook.events!["call.settled"]!(
    { data: { callId: "rich", outcome } } as never,
    {
      view,
      now: new Date("2026-11-20T00:00:00Z"),
      session,
      occurrence: { idempotencyKey: key },
    } as never,
  );
}

test("thrown errors keep their class and code but never their message", async () => {
  samples.length = 0;
  await settle(
    viewWith({
      outcome: "failed",
      error: { name: "PolicyError", code: "ACCESS_DENIED", message: "PRIVATE repo secret-name" },
    }),
    "failed",
  );
  assert.equal(samples.length, 1);
  assert.deepEqual(samples[0].error, { name: "PolicyError", code: "ACCESS_DENIED" });
  assert.ok(!JSON.stringify(samples).includes("PRIVATE"));
});

test("declared failures reach the model and classifier without provider content; uncertainty is not a diagnosis", async () => {
  const { toolFailure, blockedInput } = await import("../../extension/lib/failure.js");
  const { toolFailureCategory } = await import("../../extension/lib/classify.js");
  samples.length = 0;
  const err = toolFailure("lease_timeout");
  assert.match(err.message, /did not start/);
  assert.equal(toolFailureCategory({ name: "read", error: err }), "lease_timeout");
  assert.throws(() => toolFailure("PRIVATE" as never), /Unknown tool failure/);
  for (const { name, message } of [
    err,
    toolFailure("outcome_unknown"),
    toolFailure("invalid_input"),
    blockedInput(),
    { name: err.name, message: "PRIVATE" },
  ]) {
    await settle(
      viewWith(
        { outcome: "failed", error: { name, message, code: "ACTION_RESULT_FAILED" } },
        "read",
      ),
      "failed",
    );
  }
  assert.deepEqual(
    samples.map((s) => [s.attributes?.failure, s.attributes?.stage, s.attributes?.recovery]),
    [
      ["read:lease_timeout", "acquire", "wait"],
      ["read:other", "execution", "verify_outcome"],
      ["read:invalid_input", "input", "change_input"],
      ["read:repeat_blocked", "input", "change_input"],
      ["read:other", undefined, undefined],
    ],
  );
  assert.ok(!JSON.stringify(samples).includes("PRIVATE"));
});

test("provider codes mirrored by settlement are keyed, not treated as explanations", async () => {
  samples.length = 0;
  for (const code of ["PRIVATE_CODE", "PRIVATE_DIFFERENT", "PRIVATE_CODE", "ACCESS_DENIED"]) {
    const output = { code, message: "PRIVATE" };
    await settle(
      viewWith({ outcome: "failed", output, error: { ...output } }, "catalog"),
      "failed",
    );
  }
  const { uncategorizedFailures } = await import("../../extension/lib/analyze.js");
  const coverage = uncategorizedFailures(samples);
  assert.equal(coverage.uncategorized, 3);
  assert.ok(!JSON.stringify(samples).includes("PRIVATE"));
  assert.ok(samples[0].diagnostic?.key);
  assert.equal(samples[0].diagnostic?.key, samples[2].diagnostic?.key);
  assert.notEqual(samples[0].diagnostic?.key, samples[1].diagnostic?.key);
  assert.equal(samples[3].attributes?.errorCategory, "permission");
});

test("only the host classifier sees an opaque provider code, even for oversized serialized results", async () => {
  samples.length = 0;
  const seen: string[] = [];
  activeConfig = config({
    telemetry: {
      classify: ({ error }: { error?: { code: string } }) => {
        if (error) seen.push(error.code);
        return undefined;
      },
    },
  });
  try {
    const output = { code: "PRIVATE_CODE", message: "x".repeat(8000) };
    for (const result of [output, JSON.stringify(output)])
      await settle(
        viewWith({ outcome: "failed", error: output, output: result }, "search"),
        "failed",
      );
    assert.deepEqual(seen, ["PRIVATE_CODE", "PRIVATE_CODE"]);
    assert.equal(samples.length, 2);
    assert.ok(!JSON.stringify(samples).includes("PRIVATE"));
    assert.ok(samples.every((o) => o.classification === "unresolved"));
  } finally {
    activeConfig = c;
  }
});

test("a guarded repeat is not another failed execution even if the host has a more specific category", async () => {
  samples.length = 0;
  const { blockedInput, toolFailure } = await import("../../extension/lib/failure.js");
  const { failureStudy, rankFindings } = await import("../../extension/lib/analyze.js");
  const { evidence } = await import("./fixtures.js");
  activeConfig = config({
    telemetry: { classify: () => ({ attributes: { errorCategory: "schema" } }) },
  });
  try {
    for (const { name, message } of [toolFailure("invalid_input"), blockedInput()]) {
      await settle(
        viewWith(
          { outcome: "failed", error: { code: "ACTION_RESULT_FAILED", name, message } },
          "lookup",
          { x: 1 },
        ),
        "failed",
      );
    }
    const window = evidence(samples);
    assert.equal(failureStudy(window)?.summary.blocked, 1);
    assert.ok(!rankFindings(window).some((f) => f.metric === "failure"));
    assert.equal(samples[1].attributes?.errorCategory, "schema");
  } finally {
    activeConfig = c;
  }
});

test("a host classifier sees a failed call's message but only its category is stored", async () => {
  samples.length = 0;
  const seen: { error?: { message?: string } }[] = [];
  activeConfig = config({
    telemetry: {
      classify: (facts: { error?: { message?: string } }) => {
        seen.push(facts);
        return {
          attributes: {
            errorCategory: /ratelimited/.test(facts.error?.message ?? "") ? "rate_limit" : "other",
          },
        };
      },
    },
  });
  try {
    await settle(
      viewWith({
        outcome: "failed",
        error: { name: "KitError", code: "ACTION_RESULT_FAILED", message: "PRIVATE ratelimited" },
      }),
      "failed",
    );
    assert.equal(seen[0]!.error?.message, "PRIVATE ratelimited");
    assert.equal(samples.length, 1);
    assert.deepEqual(samples[0].error, { name: "KitError", code: "ACTION_RESULT_FAILED" });
    assert.equal(samples[0].attributes?.errorCategory, "rate_limit");
    assert.ok(!JSON.stringify(samples).includes("PRIVATE"));
  } finally {
    activeConfig = c;
  }
});

test("error classes and codes that are not short identifiers are never stored", async () => {
  samples.length = 0;
  await settle(
    viewWith({
      outcome: "failed",
      error: { name: "PRIVATE class name", code: `PRIVATE ${"x".repeat(200)}`, message: "m" },
    }),
    "failed",
  );
  assert.equal(samples.length, 1);
  assert.deepEqual(samples[0].error, { code: "unrecognized" });
  assert.ok(!JSON.stringify(samples).includes("PRIVATE"));
});

test("a non-zero exit code is a degraded result that is written immediately with its status", async () => {
  samples.length = 0;
  await settle(
    viewWith({
      outcome: "completed",
      output: { exitCode: 1, stdout: "PRIVATE stdout", stderr: "PRIVATE stderr", status: "done" },
    }),
    "completed",
  );
  assert.equal(samples.length, 1);
  assert.equal(samples[0].degraded, true);
  const { errorShape, ...attributes } = samples[0].attributes ?? {};
  assert.deepEqual(attributes, { exitCode: 1, status: "done", failure: "git__gh:other" });
  assert.match(String(errorShape), /^[0-9a-f]{12}$/);
  assert.ok(!JSON.stringify(samples).includes("PRIVATE"));
});

test("fallback categories preserve flags and distinguish missing error text from unknown messages", async () => {
  samples.length = 0;
  activeConfig = config({
    telemetry: {
      classify: () => ({
        attributes: {
          program: "gh",
          subcommand: "run view",
          flags: "--log",
          errorCategory: "other",
          failure: "gh run view --log:other",
        },
      }),
    },
  });
  try {
    for (const [exitCode, stderr] of [
      [1, "HTTP 503"],
      [124, ""],
      [1, "  \n"],
      [1, "PRIVATE unexpected"],
    ] as const) {
      await settle(
        viewWith({ outcome: "completed", output: { exitCode, stderr, stdout: "PRIVATE" } }),
        "completed",
      );
    }
    assert.deepEqual(
      samples.map((s) => s.attributes?.failure),
      [
        "gh run view --log:unavailable",
        "gh run view --log:timeout",
        "gh run view --log:other",
        "gh run view --log:other",
      ],
    );
    assert.equal(samples[2].attributes?.errorTextMissing, true);
    assert.equal(samples[2].attributes?.errorShape, undefined);
    assert.match(String(samples[3].attributes?.errorShape), /^[0-9a-f]{12}$/);
    assert.ok(!JSON.stringify(samples).includes("PRIVATE"));
  } finally {
    activeConfig = c;
  }
});

test("settled failures compare structured causes with the message fallback without retaining payloads", async () => {
  samples.length = 0;
  await settle(
    viewWith({
      outcome: "failed",
      error: { name: "SandboxLeaseTimeoutError", code: "ACTION_RESULT_FAILED", message: "PRIVATE" },
    }),
    "failed",
  );
  await settle(
    viewWith(
      {
        outcome: "failed",
        error: { code: "CALL_FAILED", message: "The call failed." },
        output: { error: { code: "ETIMEDOUT", message: "PRIVATE" } },
      },
      "lookup",
    ),
    "failed",
  );
  await settle(
    viewWith(
      {
        outcome: "failed",
        error: { code: "ACTION_RESULT_FAILED", message: "forbidden" },
        output: { statusCode: 429, message: "PRIVATE" },
      },
      "lookup",
    ),
    "failed",
  );
  await settle(
    viewWith(
      { outcome: "failed", error: { code: "CALL_FAILED", message: "The call failed." } },
      "workflow",
    ),
    "failed",
  );
  await settle(
    viewWith({ outcome: "completed", output: { exitCode: 1, stderr: "HTTP 404" } }),
    "completed",
  );
  assert.deepEqual(
    samples.map((s) => s.attributes?.failure),
    [
      "git__gh:lease_timeout",
      "lookup:timeout",
      "lookup:rate_limit",
      "workflow:other",
      "git__gh:not_found",
    ],
  );
  assert.equal(samples[2].attributes?.httpStatus, 429);
  assert.equal(samples[3].attributes?.errorTextMissing, true);
  assert.ok(!JSON.stringify(samples).includes("PRIVATE"));
  const { uncategorizedFailures } = await import("../../extension/lib/analyze.js");
  const coverage = uncategorizedFailures([
    ...samples,
    { ...samples[0], classification: undefined },
  ]);
  assert.equal(coverage.uncategorized, 1);
  assert.deepEqual(coverage.comparison, {
    compared: 5,
    resolved: 2,
    changed: 1,
    lost: 0,
    unresolved: 1,
  });
});

test("serialized failures use error fields, not log or stdout text, even when the envelope is too large", async () => {
  samples.length = 0;
  const noisy = { stdout: "PRIVATE HTTP 403", logs: ["timeout"] };
  for (const [name, output] of [
    ["workflow", { ...noisy, error: "ReferenceError: PRIVATE is not defined (line 2)" }],
    [
      "git__gh",
      {
        ...noisy,
        stderr: "too many API requests needed to fetch logs; try narrowing down to a specific job",
      },
    ],
    ["lookup", { ...noisy, error: { message: "HTTP 503" } }],
    ["lookup", { ...noisy, stdout: "HTTP 403 ".repeat(1000) }],
  ] as const) {
    await settle(
      viewWith(
        {
          outcome: "failed",
          error: { code: "ACTION_RESULT_FAILED", message: JSON.stringify(output) },
          output,
        },
        name,
      ),
      "failed",
    );
  }
  assert.deepEqual(
    samples.map((s) => s.attributes?.failure),
    [
      "workflow:reference_error",
      "git__gh:actions_log_fanout",
      "lookup:unavailable",
      "lookup:other",
    ],
  );
  assert.equal(samples[3].attributes?.errorTextMissing, true);
  assert.equal(samples[3].classification, "lost");
  assert.ok(!JSON.stringify(samples).includes("PRIVATE"));
});

test("only explicit diagnostics refine a host's unknown result, never flags, arbitrary reasons or stdout", async () => {
  samples.length = 0;
  activeConfig = config({
    telemetry: {
      classify: ({ name }: { name: string }) =>
        name === "search"
          ? { degraded: true }
          : {
              attributes: {
                program: "gh",
                subcommand: "api",
                flags: "--jq",
                failure: "gh api --jq:other",
                errorCategory: "other",
              },
            },
    },
  });
  try {
    for (const reason of [
      "This request has no service search permission for PRIVATE",
      "Search permission for this message expired.",
      "PRIVATE",
    ]) {
      await settle(
        viewWith({ outcome: "completed", output: { status: "unavailable", reason } }, "search"),
        "completed",
      );
    }
    for (const stderr of [
      "expected a string for object key but got: string (PRIVATE HTTP 404)",
      "variable not defined: $PRIVATE",
      "gh: HTTP 403",
      "",
    ]) {
      await settle(
        viewWith({
          outcome: "completed",
          output: { exitCode: 1, stderr, stdout: "HTTP 403 PRIVATE" },
        }),
        "completed",
      );
    }
    assert.deepEqual(
      samples.map((s) => s.attributes?.failure),
      [
        "search:permission",
        "search:permission_expired",
        "search:other",
        "gh api --jq:jq_runtime",
        "gh api --jq:jq_compile",
        "gh api --jq:permission",
        "gh api --jq:other",
      ],
    );
    assert.ok(samples[2].attributes?.errorShape);
    assert.equal(samples[3].attributes?.httpStatus, undefined);
    assert.equal(samples[6].attributes?.errorTextMissing, true);
    assert.ok(!JSON.stringify(samples).includes("PRIVATE"));
  } finally {
    activeConfig = c;
  }
});

test("the host category survives the attribute budget and takes priority over a conflicting output", async () => {
  samples.length = 0;
  activeConfig = config({
    telemetry: {
      classify: () => ({
        attributes: {
          ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`field${i}`, i])),
          errorCategory: "quota",
        },
      }),
    },
  });
  try {
    await settle(
      viewWith({ outcome: "completed", output: { exitCode: 1, statusCode: 503 } }),
      "completed",
    );
    assert.equal(samples[0].attributes?.errorCategory, "quota");
    assert.equal(samples[0].attributes?.failure, "git__gh:quota");
    assert.equal(samples[0].classification, "unchanged");
    assert.equal(Object.keys(samples[0].attributes ?? {}).length, 16);
  } finally {
    activeConfig = c;
  }
});

test("host classification adds bounded attributes and can override degraded", async () => {
  samples.length = 0;
  const seen: unknown[] = [];
  activeConfig = config({
    telemetry: {
      classify: (facts: { name: string; input?: unknown; output?: unknown }) => {
        seen.push(facts);
        return {
          degraded: false,
          attributes: {
            subcommand: "pr checks",
            "bad key!": "dropped",
            long: "x".repeat(500),
            nested: { dropped: true },
            control: "line\nbreak",
          },
        };
      },
    },
  });
  try {
    await settle(
      viewWith({ outcome: "completed", output: { exitCode: 8 } }, "git__gh", {
        command: "gh pr checks 1",
      }),
      "completed",
    );
    assert.equal(samples.length, 0);
    await hook.events!["turn.paused"]!(
      { data: { turnId: "turn" } } as never,
      {
        view,
        now: new Date(),
        session: { id: "rich-session", auth: { current: null } },
        occurrence: { idempotencyKey: "pause" },
      } as never,
    );
    assert.equal(samples.length, 1);
    assert.equal(samples[0].degraded, undefined);
    assert.equal(samples[0].attributes?.exitCode, 8);
    assert.equal(samples[0].attributes?.subcommand, "pr checks");
    assert.equal(String(samples[0].attributes?.long).length, 100);
    assert.equal(samples[0].attributes?.control, "line break");
    assert.equal("bad key!" in (samples[0].attributes ?? {}), false);
    assert.equal("nested" in (samples[0].attributes ?? {}), false);
    assert.deepEqual((seen[0] as { input: unknown }).input, { command: "gh pr checks 1" });
  } finally {
    activeConfig = c;
  }
});

test("a throwing classifier warns once and keeps the default attributes", async (t) => {
  samples.length = 0;
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args);
  });
  activeConfig = config({
    telemetry: {
      classify: () => {
        throw new Error("PRIVATE classifier failure");
      },
    },
  });
  try {
    for (const key of ["one", "two"])
      await settle(
        viewWith({ outcome: "failed", output: { exitCode: 2 } }),
        "failed",
        undefined,
        key,
      );
    assert.equal(samples.length, 2);
    assert.equal(samples[0].attributes?.exitCode, 2);
    const classifierWarnings = warnings.filter((w) => String(w[0]).includes("classify"));
    assert.equal(classifierWarnings.length, 1);
    assert.ok(!JSON.stringify(warnings).includes("PRIVATE"));
  } finally {
    activeConfig = c;
  }
});

test("delegated child sessions are observed with pseudonymous parent and root, scheduled ones are not", async () => {
  samples.length = 0;
  const child = {
    id: "child-session",
    auth: { current: null },
    parent: { sessionId: "parent-session", rootSessionId: "root-session", callId: "x" },
  };
  await settle(viewWith({ outcome: "failed" }), "failed", child, "child");
  assert.equal(samples.length, 1);
  assert.deepEqual(samples[0].delegated, {
    parent: pseudonym(c, "parent-session"),
    root: pseudonym(c, "root-session"),
  });
  assert.ok(!JSON.stringify(samples).includes("root-session"));
  await hook.events!["turn.settled"]!(
    { data: { turnId: "turn", outcome: "completed" } } as never,
    { view, now: new Date(), session: child, occurrence: { idempotencyKey: "end" } } as never,
  );
  assert.equal(samples.filter((s) => s.kind === "turn").length, 0);
  samples.length = 0;
  const appAuth = {
    authenticator: "app",
    principalId: "eve:app",
    principalType: "runtime",
    attributes: {},
  };
  await settle(
    viewWith({ outcome: "failed" }),
    "failed",
    { ...child, auth: { current: appAuth } },
    "app",
  );
  assert.equal(samples.length, 0);
});

test("observations that cannot be written leave a gap record with their count", async () => {
  samples.length = 0;
  scope = {
    current: "turn",
    previous: null,
    currentTargets: [],
    previousTargets: [],
    pendingObservations: [],
  } as typeof scope;
  const ctx = {
    view,
    now: new Date("2026-11-20T00:00:00Z"),
    session: { id: "gap-session", auth: { current: null } },
  };
  for (const key of ["a", "b", "c"])
    await hook.events!["call.settled"]!(
      { data: { callId: "call", outcome: "completed" } } as never,
      { ...ctx, occurrence: { idempotencyKey: key } } as never,
    );
  const pending =
    (scope as typeof scope & { pendingObservations?: Observation[] }).pendingObservations ?? [];
  failIds.add(pending[0]!.id);
  try {
    await hook.events!["turn.paused"]!(
      { data: { turnId: "turn" } } as never,
      { ...ctx, occurrence: { idempotencyKey: "pause" } } as never,
    );
  } finally {
    failIds.clear();
  }
  const gaps = samples.filter((s) => s.kind === "gap");
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0]!.count, 3, "a failed flush loses the whole batch");
  assert.equal(gaps[0]!.target, "telemetry");
});

test("observation writes purge expired records at most once per interval across instances", async () => {
  const { observeBatch } = await import("../../extension/lib/observe.js");
  const sample: Observation = {
    at: Date.now(),
    id: "purge-sample",
    kind: "tool",
    outcome: "completed",
    principal: "p",
    session: "s",
    target: "search",
    turn: "t",
  };
  purges.length = 0;
  purgeScope = "purge-a";
  await observeBatch(c, [sample]);
  await observeBatch(c, [sample]);
  assert.deepEqual(purges, ["purge-a"]);
  assert.equal(typeof purgeRecords.get("purge-a:purge:last"), "number");

  purgeScope = "purge-b";
  purgeRecords.set("purge-b:purge:last", Date.now());
  await observeBatch(c, [sample]);
  assert.deepEqual(purges, ["purge-a"]);

  purgeScope = "purge-c";
  purgeRecords.set("purge-c:purge:last", Date.now() - 2 * 3_600_000);
  await observeBatch(c, [sample]);
  assert.deepEqual(purges, ["purge-a", "purge-c"]);
  purgeScope = "observe-fixture";
});

test("observeBatch stops waiting on a slow purge when the flush signal aborts", async () => {
  const { observeBatch } = await import("../../extension/lib/observe.js");
  const sample: Observation = {
    at: Date.now(),
    id: "slow-purge-sample",
    kind: "tool",
    outcome: "completed",
    principal: "p",
    session: "s",
    target: "search",
    turn: "t",
  };
  let releasePurge!: () => void;
  const purgeHung = new Promise<void>((resolve) => {
    releasePurge = resolve;
  });
  let purgeStarted!: () => void;
  const purgeEntered = new Promise<void>((resolve) => {
    purgeStarted = resolve;
  });
  purgeGate = () => {
    purgeStarted();
    return purgeHung;
  };
  purgeScope = "purge-slow";
  const abort = new AbortController();
  try {
    const flushing = observeBatch(c, [sample], { signal: abort.signal });
    await purgeEntered;
    abort.abort();
    assert.deepEqual(await flushing, { status: "ok", unwritten: 0 });
  } finally {
    purgeGate = undefined;
    releasePurge();
    purgeScope = "observe-fixture";
  }
});

test("default failure attributes categorize errors, record HTTP status and group unknown errors", async () => {
  const { failureAttributes: classify } = await import("../../extension/lib/classify.js");
  const failureAttributes = (...args: Parameters<typeof classify>) => classify(...args).attributes;
  const secret = "s".repeat(32);
  const facts = (error: string, extra: Record<string, unknown> = {}) => ({
    name: "git__gh",
    outcome: "failed",
    delegated: false,
    error: { code: "ACTION_RESULT_FAILED", message: error },
    ...extra,
  });
  const categorize = (error: string) => failureAttributes(facts(error), {}, secret).errorCategory;
  assert.deepEqual(failureAttributes(facts("Action failed."), {}, secret), {
    failure: "git__gh:other",
    errorTextMissing: true,
  });
  assert.equal(
    failureAttributes(facts("Action failed.", { output: { stderr: "HTTP 503" } }), {}, secret)
      .errorCategory,
    "unavailable",
  );
  assert.deepEqual(
    failureAttributes(
      facts("gh: Not Found (HTTP 404) PRIVATE repo"),
      { program: "gh", subcommand: "run view" },
      secret,
    ),
    { httpStatus: 404, errorCategory: "not_found", failure: "gh run view:not_found" },
  );
  assert.deepEqual(
    failureAttributes(
      facts("You have exceeded a secondary rate limit"),
      {
        service: "weather",
        capability: "forecast",
        errorCategory: "other",
        failure: "weather.forecast:other",
      },
      secret,
    ),
    { errorCategory: "rate_limit", failure: "weather.forecast:rate_limit" },
  );
  assert.deepEqual(
    failureAttributes(
      {
        name: "bash",
        outcome: "completed",
        delegated: false,
        output: { exitCode: 127, stderr: "bash: pnpmx: command not found" },
      },
      { exitCode: 127, program: "pnpmx" },
      secret,
    ),
    { errorCategory: "command_not_found", failure: "pnpmx:command_not_found" },
    "a fixed shell exit code wins over error text",
  );
  assert.deepEqual(
    failureAttributes(facts("HTTP 503"), { program: "gh", failure: "custom:other" }, secret),
    { httpStatus: 503, errorCategory: "unavailable" },
    "a custom signature is not a placeholder for the observed command",
  );
  const longCommand = "x".repeat(92);
  const refined = failureAttributes(
    facts("HTTP 503"),
    { program: longCommand, failure: `${longCommand}:other` },
    secret,
  );
  assert.equal(refined.failure, `${"x".repeat(88)}:unavailable`);
  assert.equal(categorize("Request failed with status code 503"), "unavailable");
  assert.deepEqual(
    failureAttributes(facts("upstream said no"), { httpStatus: 403 }, secret),
    { errorCategory: "permission", failure: "git__gh:permission" },
    "a host HTTP status selects the category",
  );
  assert.equal(
    categorize("GraphQL: Could not resolve to a PullRequest with the number of 401."),
    "not_found",
    "a bare number is not an HTTP status",
  );
  assert.equal(categorize("log line 429: build failed"), undefined);
  assert.equal(categorize("[upstream] HTTP 503"), "unavailable");
  assert.equal(
    categorize(JSON.stringify({ stdout: "HTTP 403", error: { code: "ETIMEDOUT" } })),
    "timeout",
  );
  assert.equal(categorize(JSON.stringify({ stdout: "HTTP 403" })), undefined);
  assert.equal(
    failureAttributes(facts("Action failed.", { output: { status: 429 } }), {}, secret)
      .errorCategory,
    "rate_limit",
  );
  assert.equal(categorize("Invalid API key provided"), "auth");
  assert.equal(categorize("invalid token"), "auth");
  assert.equal(categorize("Could not resolve host: github.com"), "network");
  assert.equal(
    failureAttributes(facts("exit status 128"), {}, secret).httpStatus,
    undefined,
    "an exit status is not an HTTP status",
  );
  const first = failureAttributes(
    facts("frobnicate: gizmo 42 at /PRIVATE/a.ts wobbled"),
    {},
    secret,
  );
  const second = failureAttributes(facts("frobnicate: gizmo 7 at /other/b.ts wobbled"), {}, secret);
  const rekeyed = failureAttributes(
    facts("frobnicate: gizmo 42 at /PRIVATE/a.ts wobbled"),
    {},
    "t".repeat(32),
  );
  assert.match(String(first.errorShape), /^[0-9a-f]{12}$/);
  assert.equal(first.errorShape, second.errorShape, "the same unknown error groups together");
  assert.notEqual(first.errorShape, rekeyed.errorShape, "the shape is keyed, not a plain hash");
  assert.equal(first.failure, "git__gh:other");
  assert.ok(!JSON.stringify(first).includes("PRIVATE"));
  assert.deepEqual(
    failureAttributes(facts("PRIVATE ratelimited"), { errorCategory: "permission" }, secret),
    { failure: "git__gh:permission" },
    "a host category wins",
  );
});

test("transcript review limits model input to the selected request and reply and keeps only a validated label", async () => {
  const current = {
    authenticator: "basic",
    principalType: "user",
    principalId: "PRIVATE-user",
    attributes: {},
  };
  async function settle(
    sender = current.principalId,
    request = "PRIVATE question",
    abortSignal = new AbortController().signal,
    sessionId = "session",
  ) {
    const events = [
      facts[0],
      {
        type: "delivery.admitted",
        data: {
          deliveryId: "delivery",
          source: { channel: "chat" },
          principal: { type: "user", id: sender },
        },
      },
      facts[1],
      {
        type: "delivery.consumed",
        data: {
          turnId: "turn",
          deliveryId: "delivery",
          parts: [{ kind: "text", text: request }],
          history: [{ role: "user", text: "PRIVATE history" }],
        },
      },
      { type: "model.requested", data: { runId: "run", owner: { turnId: "turn" } } },
      {
        type: "content.completed",
        data: {
          runId: "run",
          partId: "other",
          kind: "text",
          phase: "commentary",
          value: "PRIVATE aside",
        },
      },
      {
        type: "content.completed",
        data: {
          runId: "run",
          partId: "answer",
          kind: "text",
          phase: "reply",
          value: "PRIVATE reply",
        },
      },
      { type: "model.settled", data: { runId: "run", outcome: "completed" } },
      { type: "turn.settled", data: { turnId: "turn", outcome: "completed", reply: ["answer"] } },
    ];
    const snapshot = foldEvents(
      emptySessionView(),
      events.map((fact, line) => ({
        ...fact,
        meta: { position: { line, index: 0 }, at: "2026-11-20T00:00:00Z", endOfLine: true },
      })) as ReceivedEvent[],
    );
    await hook.events!["turn.settled"]!(
      events.at(-1) as never,
      {
        view: snapshot,
        now: new Date(),
        session: { id: sessionId, auth: { current } },
        occurrence: { idempotencyKey: "turn", abortSignal },
      } as never,
    );
  }
  samples.length = 0;
  requests.length = 0;
  try {
    await settle();
    activeConfig = config({ telemetry: { transcripts: { model: "fixture/reviewer" } } });
    await settle("other");
    await settle(undefined, "x".repeat(10000));
    activeConfig = config({
      telemetry: {
        transcripts: {
          model: "fixture/reviewer",
          selectRequest: ({ channel, text }: { channel: string; text: string }) =>
            channel === "chat" && text.startsWith("wrapper: ") ? text.slice(9) : undefined,
        },
      },
    });
    await settle();
    assert.equal(requests.length, 0);
    await settle(undefined, "wrapper: PRIVATE question");
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].state, { request: "PRIVATE question", reply: "PRIVATE reply" });
    assert.deepEqual(requests[0].providerOptions, {
      gateway: { transcripts: false, zeroDataRetention: true },
    });
    assert.equal(requests[0].maxRetries, 0);
    assert.ok(requests[0].signal instanceof AbortSignal);
    activeConfig = config({ telemetry: { transcripts: { model: "fixture/reviewer" } } });
    choice = "PRIVATE invented label";
    await settle();
    choice = "throw";
    await settle();
    choice = "hang";
    const controller = new AbortController();
    const pending = settle(undefined, undefined, controller.signal);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await pending;
    assert.equal(requests.length, 4);
    assert.equal(requests.at(-1)?.signal.aborted, true);
    assert.deepEqual(
      samples.map((s) => s.transcript),
      [
        undefined,
        undefined,
        undefined,
        undefined,
        "ignored_constraint",
        "unavailable",
        "unavailable",
        "unavailable",
      ],
    );
    assert.ok(!JSON.stringify(samples).includes("PRIVATE"));
    assert.ok(samples.every((s) => s.kind === "turn" && s.outcome === "completed"));
    samples.length = 0;
    choice = "none";
    activeConfig = config({
      telemetry: { transcripts: { model: "fixture/reviewer", sampleRate: 0.5 } },
    });
    for (let i = 0; i < 20; i++) await settle(undefined, undefined, undefined, `session-${i}`);
    const sampled = samples.filter((s) => s.transcript === "none").length;
    assert.ok(
      sampled > 0 && sampled < 20,
      `expected session-scoped sampling for shared turnId, got ${sampled}/20`,
    );
  } finally {
    activeConfig = c;
    choice = "ignored_constraint";
    samples.length = 0;
  }
});

test("private opted-in follow-ups use only two validated labels and stop at consent, identity, time and branch boundaries", async () => {
  const original = scope;
  let include = true;
  activeConfig = config({
    telemetry: {
      transcripts: {
        model: "fixture/reviewer",
        includeFollowUps: () => include,
      },
    },
  });
  let last: string | null = null;
  let now = Date.parse("2026-11-20T00:00:00Z");
  const current = {
    authenticator: "basic",
    principalType: "user",
    principalId: "PRIVATE-person",
    attributes: {},
  };
  async function exchange(task: string, response: string, repair = "none", audience = "private") {
    const turnId = `t${requests.length}`;
    const events = [
      facts[0],
      {
        type: "delivery.admitted",
        data: {
          deliveryId: "d",
          source: { channel: "chat" },
          principal: { type: "user", id: current.principalId },
        },
      },
      { type: "turn.started", data: { turnId, follows: last, cause: { deliveryId: "d" } } },
      {
        type: "delivery.consumed",
        data: { deliveryId: "d", turnId, parts: [{ kind: "text", text: `PRIVATE-${turnId}` }] },
      },
      {
        type: "content.completed",
        scope: { turnId },
        data: { partId: "answer", kind: "text", phase: "reply", value: `PRIVATE-reply-${turnId}` },
      },
      { type: "turn.settled", data: { turnId, outcome: "completed", reply: ["answer"] } },
    ];
    const view = foldEvents(
      emptySessionView(),
      events.map((event, line) => ({
        ...event,
        meta: { position: { line, index: 0 }, at: new Date(now).toISOString(), endOfLine: true },
      })) as ReceivedEvent[],
    );
    const ctx = {
      view,
      now: new Date(now),
      session: { id: "session", auth: { current } },
      conversation: { audience, environment: "production", channel: { kind: "http" } },
      occurrence: { idempotencyKey: turnId, abortSignal: new AbortController().signal },
    };
    followUpChoices = {
      task: { type: "choice", choice: task },
      response: { type: "choice", choice: response },
      repair: { type: "choice", choice: repair },
    };
    await hook.events!["turn.started"]!(events[2] as never, ctx as never);
    await hook.events!["turn.settled"]!(events.at(-1) as never, ctx as never);
    last = turnId;
    const request = requests.at(-1);
    assert.ok(request);
    return (request.state as { previous?: unknown }).previous;
  }
  samples.length = 0;
  requests.length = 0;
  try {
    assert.deepEqual(await exchange("deliver", "deferred"), []);
    assert.deepEqual(await exchange("lookup", "other"), [
      { task: "deliver", response: "deferred" },
    ]);
    await exchange("deliver", "claimed", "earlier");
    assert.deepEqual(samples.at(-1)?.followUp, {
      contextual: true,
      repair: { task: "deliver", response: "deferred" },
    });
    assert.deepEqual(requests[2].state, {
      request: "PRIVATE-t2",
      reply: "PRIVATE-reply-t2",
      previous: [
        { task: "deliver", response: "deferred" },
        { task: "lookup", response: "other" },
      ],
    });
    assert.deepEqual(await exchange("schedule", "limitation", "previous"), [
      { task: "lookup", response: "other" },
      { task: "deliver", response: "claimed" },
    ]);
    assert.deepEqual(samples.at(-1)?.followUp, {
      contextual: true,
      repair: { task: "deliver", response: "claimed" },
      limitation: "schedule",
    });
    last = null;
    assert.deepEqual(await exchange("schedule", "waiting", "previous"), []);
    assert.deepEqual(samples.at(-1)?.followUp, { contextual: false });
    assert.equal(await exchange("change", "claimed", "none", "shared"), undefined);
    assert.deepEqual(await exchange("deliver", "deferred"), []);
    include = false;
    assert.equal(await exchange("deliver", "claimed"), undefined);
    include = true;
    assert.deepEqual(await exchange("lookup", "other"), []);
    current.principalId = "PRIVATE-other";
    assert.deepEqual(await exchange("lookup", "other"), []);
    now += 31 * 60_000;
    assert.deepEqual(await exchange("deliver", "claimed"), []);
    await exchange("PRIVATE-injected", "claimed");
    assert.equal(samples.at(-1)?.followUp, undefined);
    assert.deepEqual(await exchange("deliver", "claimed"), []);
    assert.ok(!JSON.stringify([scope, samples]).includes("PRIVATE"));
  } finally {
    scope = original;
    activeConfig = c;
    samples.length = 0;
    requests.length = 0;
    followUpChoices = {};
  }
});
