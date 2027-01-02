import { describe, expect, it, vi } from "vitest";

import { createRunIo, resolveBareWakeFromRun, TOKEN_PREFIX } from "#hosts/world/world-actor-io.js";
import type { WorldEventCreate, WorldPort } from "#hosts/world/world-port.js";

function createStubWorld(overrides: Partial<WorldPort> = {}) {
  const createdEvents: Array<{
    readonly data: WorldEventCreate;
    readonly params?: Parameters<WorldPort["events"]["create"]>[2];
    readonly runId: string;
  }> = [];

  const world: WorldPort = {
    capabilities: { inBandFence: true },
    events: {
      create: vi.fn(async (runId, data, params) => {
        createdEvents.push({ data, params, runId });
        const seq = createdEvents.length;
        return {
          event: {
            eventId: `evnt_${seq}`,
            eventType: data.eventType,
          },
          events: [],
          hasMore: false,
        };
      }),
      list: vi.fn(async () => ({ cursor: null, data: [], hasMore: false })),
    },
    hooks: {
      getByToken: vi.fn(async () => {
        const error = new Error("not found");
        error.name = "HookNotFoundError";
        throw error;
      }),
    },
    queue: vi.fn(async () => ({})),
    runs: {
      get: vi.fn(async (runId) => ({ runId, status: "running" })),
      list: vi.fn(async () => ({ cursor: null, data: [], hasMore: false })),
    },
    specVersion: 11,
    steps: {
      get: vi.fn(async () => ({})),
    },
    streams: {
      close: vi.fn(async () => {}),
      get: vi.fn(async () => new ReadableStream()),
      getChunks: vi.fn(async () => ({ cursor: null, data: [], hasMore: false })),
      getInfo: vi.fn(async () => ({ tailIndex: -1 })),
      write: vi.fn(async () => {}),
    },
    ...overrides,
  };

  return { createdEvents, world };
}

describe("WorldActor retire-dev-host handoff invariants", () => {
  it("stamps queueNamespace, replay: false, and subagent route in run_created executionContext", async () => {
    const { createdEvents, world } = createStubWorld();
    const io = createRunIo(
      {
        encryption: "off",
        queueNamespace: "eveactor74657374",
        route: ["reviewer"],
        world,
      },
      11,
    );

    const handle = await io.open("sess-1::sub::reviewer", true);
    expect(handle).toBeDefined();

    const runCreated = createdEvents.find((e) => e.data.eventType === "run_created");
    expect(runCreated).toBeDefined();
    expect(
      runCreated?.data.eventType === "run_created" && runCreated.data.eventData.executionContext,
    ).toEqual({
      eveEncryption: "none",
      queueNamespace: "eveactor74657374",
      replay: false,
      route: ["reviewer"],
    });
  });

  it("passes resumePayloadDigest alongside resumeId on hook_received", async () => {
    const { createdEvents, world } = createStubWorld();
    const io = createRunIo({ encryption: "off", world }, 11);
    const handle = (await io.open("sess-2", true))!;

    await io.post(handle, { kind: "cancel", turnId: "t-1" }, "resume-123");

    const hookReceived = createdEvents.find((e) => e.data.eventType === "hook_received");
    expect(hookReceived).toBeDefined();
    expect(hookReceived?.params).toEqual({
      inBand: false,
      resumeId: "resume-123",
      resumePayloadDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it("resolves bare { runId } queue wakes from startHook.token and executionContext.route", async () => {
    const { world } = createStubWorld({
      runs: {
        get: vi.fn(async (runId) => ({
          executionContext: { queueNamespace: "eveactor01", replay: false, route: ["worker"] },
          runId,
          startHook: { token: `${TOKEN_PREFIX}sess-root::sub::worker` },
          status: "running",
        })),
        list: vi.fn(async () => ({ cursor: null, data: [], hasMore: false })),
      },
    });

    const resolved = await resolveBareWakeFromRun(world, { runId: "wrun_01ABC" });
    expect(resolved).toEqual({
      eve: 1,
      reason: "backstop",
      route: ["worker"],
      sessionId: "sess-root::sub::worker",
    });

    expect(await resolveBareWakeFromRun(world, { nope: true })).toBeUndefined();
  });
});
