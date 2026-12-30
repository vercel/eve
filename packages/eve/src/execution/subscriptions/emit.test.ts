import { beforeEach, expect, it, vi } from "vitest";

import { z } from "zod";

import { scopeLegacySubscriptionEventId } from "#backcompat/pre-1-28-hosted-agent/index.js";
import { channelEventKey, resolutionKey } from "./keys.js";
import { SCOPE_RESOLUTION } from "#shared/channel-subscriptions.js";
import { resolveChannelScopes } from "./resolve.js";

const host = vi.hoisted(() => ({ emit: vi.fn() }));
vi.mock("#execution/hosts.js", () => ({
  installedDurableHost: () => ({ subscriptions: { emit: host.emit } }),
}));

const { createEmitChannelEventFn } = await import("./emit.js");

const events = [
  {
    name: "build.failed",
    description: "A build failed.",
    inputSchema: z.strictObject({ project: z.string() }),
  },
];
const catalog = async () => events;
const occurrence = { id: "o1", data: {} };
const artifacts = { kind: "disk", appRoot: "/virtual" } as const;

beforeEach(() => {
  host.emit.mockReset().mockResolvedValue(true);
});

it("hands a declared event to the subscriptions holding its scope", async () => {
  const emit = createEmitChannelEventFn("ci", catalog, () => artifacts);

  await expect(emit("build.failed", { project: "web" }, occurrence)).resolves.toBe(true);

  expect(host.emit).toHaveBeenCalledWith(
    "ci",
    [channelEventKey("build.failed", { project: "web" })],
    occurrence,
    artifacts,
  );
});

it("hands a list of scopes to the subscriptions in one call, each as its own key", async () => {
  const emit = createEmitChannelEventFn("ci", catalog, () => artifacts);

  await emit("build.failed", [{ project: "web" }, { project: "api" }], occurrence);

  expect(host.emit).toHaveBeenCalledExactlyOnceWith(
    "ci",
    [
      channelEventKey("build.failed", { project: "web" }),
      channelEventKey("build.failed", { project: "api" }),
    ],
    occurrence,
    artifacts,
  );
});

it("throws for an event the channel does not declare, naming the closest ones", async () => {
  const emit = createEmitChannelEventFn("ci", catalog, () => artifacts);

  await expect(emit("build.faild", { project: "web" }, occurrence)).rejects.toThrow(
    'Channel "ci" does not declare the event "build.faild"',
  );
  await expect(emit("build.faild", { project: "web" }, occurrence)).rejects.toThrow(
    "Closest events: build.failed.",
  );
  expect(host.emit).not.toHaveBeenCalled();
});

it("throws when the scope does not match the event's input schema", async () => {
  const emit = createEmitChannelEventFn("ci", catalog, () => artifacts);

  await expect(emit("build.failed", { repo: "web" }, occurrence)).rejects.toThrow(
    'Subscription input does not match the schema of "build.failed"',
  );
  expect(host.emit).not.toHaveBeenCalled();
});

it("throws when the channel declares no events at all", async () => {
  await expect(
    createEmitChannelEventFn("ci", undefined, () => artifacts)(
      "build.failed",
      { project: "web" },
      occurrence,
    ),
  ).rejects.toThrow('Channel "ci" does not declare the event "build.failed"');
});

it("emits scoped and legacy unscoped keys for hosted builds, avoids duplicate scope resolution, and keeps strict served agents scoped-only", async () => {
  const resolvableEvents = [
    {
      name: "build.failed",
      description: "A build failed.",
      inputSchema: z.strictObject({ project: z.string() }),
      [SCOPE_RESOLUTION]: {
        group: (input: { readonly project: string }) => ({ org: input.project }),
        resolve: async () => ({ data: {}, scopes: [{ project: "web" }] }),
      },
    },
  ];
  const hostedSource = {
    agentId: "route:/eve/alpha",
    kind: "bundled" as const,
    legacyAgentNames: ["alpha"],
  };
  const overrideSource = { agentId: "ref:served", appRoot: "/virtual", kind: "disk" as const };
  const scopedKey = channelEventKey("build.failed", { project: "web" }, "route:/eve/alpha");
  const legacyKey = channelEventKey("build.failed", { project: "web" });
  const scopedLegacyOccurrence = {
    data: {},
    id: scopeLegacySubscriptionEventId("o1", "route:/eve/alpha"),
  };

  await createEmitChannelEventFn(
    "ci",
    async () => resolvableEvents,
    () => hostedSource,
  )("build.failed", { project: "web" }, occurrence);
  expect(host.emit.mock.calls).toEqual([
    ["ci", [scopedKey], occurrence, hostedSource],
    ["ci", [legacyKey], scopedLegacyOccurrence, hostedSource],
    [
      "ci",
      [resolutionKey("build.failed", { org: "web" }, "route:/eve/alpha")],
      { ...occurrence, resolveEvent: "build.failed" },
      hostedSource,
    ],
  ]);

  host.emit
    .mockReset()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  await expect(
    createEmitChannelEventFn(
      "ci",
      async () => resolvableEvents,
      () => hostedSource,
    )("build.failed", { project: "web" }, occurrence),
  ).resolves.toBe(true);
  expect(host.emit).toHaveBeenNthCalledWith(
    4,
    "ci",
    [resolutionKey("build.failed", { org: "web" })],
    { ...occurrence, resolveEvent: "build.failed" },
    hostedSource,
  );

  host.emit.mockReset().mockResolvedValue(true);
  await resolveChannelScopes(
    { emit: host.emit },
    {
      channels: [{ definition: { catalog: async () => resolvableEvents }, name: "ci" } as never],
      connections: [],
    },
    "ci",
    { data: {}, id: "o1", resolveEvent: "build.failed" },
    hostedSource,
  );
  expect(host.emit.mock.calls).toEqual([
    ["ci", [scopedKey], { data: {}, id: "o1" }, hostedSource],
    ["ci", [legacyKey], scopedLegacyOccurrence, hostedSource],
  ]);

  host.emit.mockReset().mockResolvedValue(false);
  await createEmitChannelEventFn(
    "ci",
    async () => resolvableEvents,
    () => overrideSource,
  )("build.failed", { project: "web" }, occurrence);
  expect(host.emit.mock.calls).toEqual([
    [
      "ci",
      [channelEventKey("build.failed", { project: "web" }, "ref:served")],
      occurrence,
      overrideSource,
    ],
    [
      "ci",
      [resolutionKey("build.failed", { org: "web" }, "ref:served")],
      { ...occurrence, resolveEvent: "build.failed" },
      overrideSource,
    ],
  ]);
});
