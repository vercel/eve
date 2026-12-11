import { expect, it, vi } from "vitest";

import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import type { SubscriptionBinding } from "#runtime/subscriptions/state.js";
import type { SubscriptionFilter } from "#runtime/subscriptions/filter.js";

const source = vi.hoisted(() => ({
  open: vi.fn(async () => ({ opened: { key: "k", expiresAt: null } })),
  deliver: vi.fn(async (_input: unknown) => {}),
  close: vi.fn(async () => {}),
}));
vi.mock("#runtime/subscriptions/sources/index.js", () => ({ subscriptionSource: () => source }));
vi.mock("#compiler/stack/compiled-agent.js", () => ({ fromCompiledBundle: () => ({}) }));

const { createInProcessSubscriptionOwners } = await import("./subscriptions.js");

const bundle = {} as CompiledBundle;
const disk = { kind: "disk", appRoot: "/virtual" } as const;
const binding = (id: string, filter?: SubscriptionFilter): SubscriptionBinding => ({
  id,
  source: { kind: "channel", name: "github", event: "run", key: "k", input: {}, ttlMs: null },
  sessionId: "s1",
  executionPrincipal: "p1",
  auth: null,
  filter,
});
const occurrence = (id: string, conclusion: string) => ({ id, data: { payload: { conclusion } } });
const failures: SubscriptionFilter = { all: [{ path: "payload.conclusion", in: ["failure"] }] };
const deliveredTo = () =>
  source.deliver.mock.calls.map(([input]) => (input as { binding: { id: string } }).binding.id);

async function owners() {
  source.deliver.mockClear();
  const host = createInProcessSubscriptionOwners();
  await host.owners.start(binding("filtered", failures), bundle);
  await host.owners.start(binding("all"), bundle);
  return host.owners;
}

it("wakes only the subscribers whose filter matches an emitted event, and still reports a subscriber", async () => {
  const subscribed = await owners();
  expect(await subscribed.emit("github", "k", occurrence("e1", "success"), disk)).toBe(true);
  expect(deliveredTo()).toEqual(["all"]);

  expect(await subscribed.emit("github", "k", occurrence("e2", "failure"), disk)).toBe(true);
  expect(deliveredTo()).toEqual(["all", "filtered", "all"]);
});

it("drops a direct delivery its binding's filter rejects and reports the binding as live", async () => {
  const subscribed = await owners();
  const from = { kind: "channel", name: "github" } as const;
  expect(await subscribed.deliver("filtered", from, occurrence("e1", "success"), disk)).toBe(true);
  expect(source.deliver).not.toHaveBeenCalled();

  expect(await subscribed.deliver("filtered", from, occurrence("e2", "failure"), disk)).toBe(true);
  expect(deliveredTo()).toEqual(["filtered"]);
  expect(await subscribed.deliver("unknown", from, occurrence("e3", "failure"), disk)).toBe(false);
});
