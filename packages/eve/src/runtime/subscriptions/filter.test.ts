import { expect, it } from "vitest";
import {
  canonicalizeSubscriptionFilter,
  matchesSubscriptionFilter,
  passesSubscriptionFilter,
  withSubscriptionFilter,
  subscriptionFilterJsonSchema,
  validateSubscriptionFilter,
  type SubscriptionFilter,
} from "./filter.js";
import { defineJsonSchema } from "#tools/schema.js";
import type { JsonValue } from "#shared/json.js";
import type { SubscriptionBinding } from "#runtime/subscriptions/state.js";

const data: JsonValue = {
  payload: {
    action: "completed",
    nothing: null,
    workflow_run: {
      conclusion: "failure",
      head_branch: "feature",
      name: "Scorecards",
      event: "push",
      run_attempt: 2,
      pull_requests: [{ number: 7 }],
    },
  },
  numbers: [1, 2],
};

const matches = (filter: SubscriptionFilter, value: JsonValue = data) =>
  matchesSubscriptionFilter(filter, value);

it("compares a scalar at a path with eq, neq, in and notIn", () => {
  const path = "payload.workflow_run.conclusion";
  expect(matches({ all: [{ path, eq: "failure" }] })).toBe(true);
  expect(matches({ all: [{ path, eq: "success" }] })).toBe(false);
  expect(matches({ all: [{ path, neq: "success" }] })).toBe(true);
  expect(matches({ all: [{ path, neq: "failure" }] })).toBe(false);
  expect(matches({ all: [{ path, in: ["failure", "timed_out"] }] })).toBe(true);
  expect(matches({ all: [{ path, in: ["success"] }] })).toBe(false);
  expect(matches({ all: [{ path, notIn: ["success"] }] })).toBe(true);
  expect(matches({ all: [{ path, notIn: ["failure"] }] })).toBe(false);
  expect(matches({ all: [{ path: "payload.workflow_run.run_attempt", eq: 2 }] })).toBe(true);
});

it("requires every operator on one condition to hold", () => {
  const path = "payload.workflow_run.conclusion";
  expect(matches({ all: [{ path, exists: true, in: ["failure"], neq: "x" }] })).toBe(true);
  expect(matches({ all: [{ path, exists: true, in: ["failure"], neq: "failure" }] })).toBe(false);
});

it("treats a missing path and an explicit null differently", () => {
  expect(matches({ all: [{ path: "payload.nothing", exists: true }] })).toBe(true);
  expect(matches({ all: [{ path: "payload.absent", exists: true }] })).toBe(false);
  expect(matches({ all: [{ path: "payload.absent", exists: false }] })).toBe(true);
  expect(matches({ all: [{ path: "payload.nothing", exists: false }] })).toBe(false);
  expect(matches({ all: [{ path: "payload.nothing", eq: null }] })).toBe(true);
  expect(matches({ all: [{ path: "payload.absent", eq: null }] })).toBe(false);
});

it("fails closed when a path is missing or holds an object or array", () => {
  for (const path of ["payload.absent", "payload.workflow_run", "numbers"]) {
    expect(matches({ all: [{ path, neq: "x" }] })).toBe(false);
    expect(matches({ all: [{ path, notIn: ["x"] }] })).toBe(false);
    expect(matches({ all: [{ path, eq: "x" }] })).toBe(false);
    expect(matches({ all: [{ path, in: ["x"] }] })).toBe(false);
  }
});

it("walks array indexes and refuses an index past the end or a non-index segment", () => {
  expect(matches({ all: [{ path: "numbers.1", eq: 2 }] })).toBe(true);
  expect(matches({ all: [{ path: "payload.workflow_run.pull_requests.0.number", eq: 7 }] })).toBe(
    true,
  );
  expect(matches({ all: [{ path: "numbers.2", exists: true }] })).toBe(false);
  expect(matches({ all: [{ path: "numbers.01", exists: true }] })).toBe(false);
  expect(matches({ all: [{ path: "numbers.length", exists: true }] })).toBe(false);
});

it("never resolves an inherited property", () => {
  for (const path of [
    "toString",
    "payload.constructor",
    "payload.__proto__",
    "numbers.constructor",
  ])
    expect(matches({ all: [{ path, exists: true }] })).toBe(false);
});

it("matches the CI bot's workflow_run filter on all and any together", () => {
  const filter: SubscriptionFilter = {
    all: [
      {
        path: "payload.workflow_run.conclusion",
        in: ["failure", "timed_out", "action_required"],
      },
    ],
    any: [
      { path: "payload.workflow_run.head_branch", eq: "main" },
      { path: "payload.workflow_run.name", eq: "Scorecards" },
      { path: "payload.workflow_run.event", eq: "schedule" },
    ],
  };
  expect(matches(filter)).toBe(true);
  const run = (data as { payload: { workflow_run: object } }).payload.workflow_run;
  const withRun = (change: object): JsonValue => ({
    payload: { workflow_run: { ...run, ...change } },
  });
  expect(matches(filter, withRun({ name: "ci" }))).toBe(false);
  expect(matches(filter, withRun({ name: "ci", head_branch: "main" }))).toBe(true);
  expect(matches(filter, withRun({ conclusion: "success" }))).toBe(false);
});

it("accepts a filter with only all or only any, and rejects an empty one", () => {
  expect(matches({ any: [{ path: "numbers.0", eq: 9 }] })).toBe(false);
  expect(matches({ any: [{ path: "numbers.0", eq: 1 }] })).toBe(true);
  expect(matches({ all: [{ path: "numbers.0", eq: 1 }] })).toBe(true);
});

it("validates the filter beyond what its JSON Schema says", () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ path: `a${index}`, exists: true }));
  const bad: [SubscriptionFilter, RegExp][] = [
    [{}, /at least one condition/],
    [{ all: [] }, /at least one condition/],
    [{ all: many(17), any: many(16) }, /more than 32/],
    [{ all: [{ path: "", exists: true }] }, /empty segment/],
    [{ all: [{ path: ".a", exists: true }] }, /empty segment/],
    [{ all: [{ path: "a.", exists: true }] }, /empty segment/],
    [{ all: [{ path: "a..b", exists: true }] }, /empty segment/],
    [{ all: [{ path: Array(17).fill("a").join("."), exists: true }] }, /more than 16 segments/],
    [{ all: [{ path: "a.__proto__", exists: true }] }, /reserved/],
    [{ all: [{ path: "constructor", exists: true }] }, /reserved/],
    [{ all: [{ path: "prototype.a", exists: true }] }, /reserved/],
    [{ all: [{ path: "a" }] }, /needs one of/],
    [{ all: [{ path: "a", in: [] }] }, /1 to 64/],
    [{ all: [{ path: "a", notIn: Array(65).fill("x") }] }, /1 to 64/],
    [{ all: [{ path: "a", eq: Number.POSITIVE_INFINITY }] }, /not finite/],
    [{ all: [{ path: "a", in: [Number.NaN] }] }, /not finite/],
  ];
  for (const [filter, message] of bad) expect(validateSubscriptionFilter(filter)).toMatch(message);
  expect(validateSubscriptionFilter({ all: [{ path: "a.b.0", eq: null }] })).toBeUndefined();
});

it("rejects a path over 256 characters, an unknown key and a non-scalar value through the schema", async () => {
  const schema = defineJsonSchema(subscriptionFilterJsonSchema());
  const check = async (value: unknown) => (await schema["~standard"].validate(value)).issues;
  expect(await check({ all: [{ path: "a", exists: true }] })).toBeUndefined();
  expect(await check({ all: [{ path: "a".repeat(257), exists: true }] })).toBeDefined();
  expect(await check({ all: [{ path: "a", exists: true, regex: "x" }] })).toBeDefined();
  expect(await check({ all: [{ path: "a", eq: { nested: 1 } }] })).toBeDefined();
  expect(await check({ all: [], any: [{ path: "a", exists: true }] })).toBeDefined();
});

it("canonicalizes reordered and duplicate conditions and values to the same filter", () => {
  const a: SubscriptionFilter = {
    all: [
      { path: "x", in: ["b", "a", "b"] },
      { path: "y", eq: 1 },
    ],
    any: [{ path: "z", notIn: [2, 1] }],
  };
  const b: SubscriptionFilter = {
    any: [{ notIn: [1, 2, 1], path: "z" }],
    all: [
      { eq: 1, path: "y" },
      { in: ["a", "b"], path: "x" },
      { path: "y", eq: 1 },
    ],
  };
  expect(canonicalizeSubscriptionFilter(a)).toEqual(canonicalizeSubscriptionFilter(b));
  expect(JSON.stringify(canonicalizeSubscriptionFilter(a))).toBe(
    JSON.stringify(canonicalizeSubscriptionFilter(b)),
  );
  expect(canonicalizeSubscriptionFilter({ all: [{ path: "p", exists: false }], any: [] })).toEqual({
    all: [{ path: "p", exists: false }],
  });
});

it("rejects a path longer than the limit", () => {
  expect(validateSubscriptionFilter({ all: [{ path: "a".repeat(257), eq: 1 }] })).toContain(
    "longer",
  );
});

it("adds a filter to a value only when there is one", () => {
  expect(withSubscriptionFilter({ id: "x" }, undefined)).not.toHaveProperty("filter");
  const filter = { all: [{ path: "a", exists: true }] };
  expect(withSubscriptionFilter({ id: "x" }, filter)).toEqual({ id: "x", filter });
});

const bindingOf = (
  kind: "channel" | "connection",
  filter?: SubscriptionFilter,
): SubscriptionBinding => ({ source: { kind }, filter }) as never;

it("evaluates a connection delivery's event data, and lets its control frames through", () => {
  const filter: SubscriptionFilter = { all: [{ path: "issue", eq: "ABC-1" }] };
  const connection = bindingOf("connection", filter);
  const event = (issue: string) => ({ event: { name: "n", data: { issue } } });
  expect(passesSubscriptionFilter(connection, event("ABC-1"))).toBe(true);
  expect(passesSubscriptionFilter(connection, event("ABC-2"))).toBe(false);
  expect(passesSubscriptionFilter(connection, { control: { type: "gap", cursor: null } })).toBe(
    true,
  );
  expect(
    passesSubscriptionFilter(connection, {
      control: { type: "terminated", error: { code: 1, message: "gone" } },
    }),
  ).toBe(true);
  expect(passesSubscriptionFilter(bindingOf("channel", filter), { issue: "ABC-1" })).toBe(true);
  expect(passesSubscriptionFilter(bindingOf("channel", filter), event("ABC-1"))).toBe(false);
  expect(passesSubscriptionFilter(bindingOf("connection"), event("ABC-2"))).toBe(true);
});
