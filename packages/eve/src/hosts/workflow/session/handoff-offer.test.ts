import { afterEach, describe, expect, it, vi } from "vitest";

import { createLocalCancelController } from "#execution/session-inbox/inbox.js";
import { SESSION_CHECKPOINT_VERSION } from "#execution/session/checkpoint.js";
import {
  handoffLeaseToken,
  handoffOfferStreamName,
  MAX_HANDOFF_OFFER_BYTES,
  readLatestHandoffOffer,
  writeHandoffOffer,
  type HandoffOffer,
  type OfferWorld,
} from "#hosts/workflow/session/handoff-offer.js";
import { createTestSessionState } from "#testing/session-state.js";

const STREAM_NAME = Symbol.for("WORKFLOW_STREAM_NAME");
const STREAM_RUN_ID = Symbol.for("WORKFLOW_STREAM_SERVER_RUN_ID");
const STREAM_DEPLOYMENT_ID = Symbol.for("WORKFLOW_STREAM_SERVER_DEPLOYMENT_ID");
const STREAM_PUBLIC_KEY = Symbol.for("WORKFLOW_STREAM_SERVER_PUBLIC_KEY");

afterEach(() => {
  vi.useRealTimers();
});

function forwardedWritable(): WritableStream<Uint8Array> {
  const stream = new WritableStream<Uint8Array>();
  Object.assign(stream, {
    [STREAM_DEPLOYMENT_ID]: "dpl_anchor",
    [STREAM_NAME]: "strm_anchor_user",
    [STREAM_PUBLIC_KEY]: "pub_key_base64",
    [STREAM_RUN_ID]: "wrun_anchor",
  });
  return stream;
}

function sampleOffer(overrides: Partial<HandoffOffer> = {}): HandoffOffer {
  return {
    activationToken: "wrun_old:handoff:0",
    attemptKey: "wrun_old:0",
    checkpoint: {
      admittedDeliveryKeys: ["k1"],
      history: [{ content: "Alice says hello.", kind: "user", role: "user" }],
      serializedContext: { "eve.stateLayout": 1 },
      sessionState: createTestSessionState({ sessionId: "wrun_anchor" }),
      sessionTimeoutMs: 60_000,
      version: SESSION_CHECKPOINT_VERSION,
    },
    hookTokens: ["eve:session:wrun_anchor:inbox", "channel:alias"],
    sessionId: "wrun_anchor",
    sessionWritable: forwardedWritable(),
    sourceRunId: "wrun_old",
    version: 1,
    ...overrides,
  };
}

function createMemoryOfferWorld(options?: {
  readonly encryptionKey?: Uint8Array;
  readonly getEncryptionKeyForRun?: OfferWorld["getEncryptionKeyForRun"];
  readonly splitWrites?: boolean;
}) {
  const streams = new Map<string, Uint8Array[]>();
  const getEncryptionKeyForRun =
    options?.getEncryptionKeyForRun ??
    (options?.encryptionKey === undefined ? undefined : vi.fn(async () => options.encryptionKey));
  const write = vi.fn(async (runId: string, name: string, chunk: string | Uint8Array) => {
    const key = `${runId}:${name}`;
    const list = streams.get(key) ?? [];
    list.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
    streams.set(key, list);
  });
  const get = vi.fn(async (runId: string, name: string, startIndex = 0) => {
    const list = streams.get(`${runId}:${name}`) ?? [];
    const start = startIndex < 0 ? Math.max(0, list.length + startIndex) : startIndex;
    const tail = list.slice(start);
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const entry of tail) {
          if (options?.splitWrites === true && entry.byteLength > 2) {
            controller.enqueue(entry.subarray(0, 2));
            controller.enqueue(entry.subarray(2, 10));
            controller.enqueue(entry.subarray(10));
          } else {
            controller.enqueue(entry);
          }
        }
      },
    });
  });
  const world: OfferWorld = {
    ...(getEncryptionKeyForRun !== undefined && { getEncryptionKeyForRun }),
    streams: { get, write },
  };
  return { get, getEncryptionKeyForRun, streams, world, write };
}

describe("handoff offer codec and stream I/O", () => {
  it("derives offer stream name and lease token deterministically", () => {
    expect(handoffOfferStreamName("wrun_01ABC")).toBe("strm_01ABC_eve_offer");
    expect(handoffLeaseToken("wrun_01ABC:2")).toBe("eve:handoff:lease:wrun_01ABC:2");
  });

  it.each([
    { encrypted: false, splitWrites: false },
    { encrypted: true, splitWrites: true },
  ])(
    "round-trips offers preserving forwarded writable metadata (encrypted=$encrypted, split=$splitWrites)",
    async ({ encrypted, splitWrites }) => {
      const encryptionKey = encrypted ? crypto.getRandomValues(new Uint8Array(32)) : undefined;
      const { getEncryptionKeyForRun, world } = createMemoryOfferWorld({
        encryptionKey,
        splitWrites,
      });

      const first = sampleOffer({ attemptKey: "wrun_old:0" });
      const latest = sampleOffer({
        activationToken: "wrun_old:handoff:1",
        attemptKey: "wrun_old:1",
      });
      await expect(writeHandoffOffer(world, first)).resolves.toBe("published");
      await expect(writeHandoffOffer(world, latest)).resolves.toBe("published");

      const read = await readLatestHandoffOffer(world, {
        deploymentId: "dpl_old",
        runId: "wrun_old",
        timeoutMs: 1_000,
      });

      expect(read).toBeDefined();
      expect(read?.version).toBe(1);
      expect(read?.attemptKey).toBe("wrun_old:1");
      expect(read?.activationToken).toBe("wrun_old:handoff:1");
      expect(read?.sessionId).toBe("wrun_anchor");
      expect(read?.hookTokens).toEqual(latest.hookTokens);
      expect(read?.checkpoint.admittedDeliveryKeys).toEqual(["k1"]);
      expect(read?.checkpoint.history).toEqual(latest.checkpoint.history);

      expect(read?.sessionWritable).toBeInstanceOf(WritableStream);
      expect(Reflect.get(read!.sessionWritable, STREAM_NAME)).toBe("strm_anchor_user");
      expect(Reflect.get(read!.sessionWritable, STREAM_RUN_ID)).toBe("wrun_anchor");
      expect(Reflect.get(read!.sessionWritable, STREAM_DEPLOYMENT_ID)).toBe("dpl_anchor");
      expect(Reflect.get(read!.sessionWritable, STREAM_PUBLIC_KEY)).toBe("pub_key_base64");

      if (encrypted) {
        expect(getEncryptionKeyForRun).toHaveBeenCalledWith("wrun_old", undefined);
        expect(getEncryptionKeyForRun).toHaveBeenLastCalledWith("wrun_old", {
          deploymentId: "dpl_old",
        });
      }
    },
  );

  it("skips publishing without writing when payload exceeds MAX_HANDOFF_OFFER_BYTES", async () => {
    const { world, write } = createMemoryOfferWorld();
    const random = new Uint8Array(MAX_HANDOFF_OFFER_BYTES + 64 * 1024);
    for (let offset = 0; offset < random.byteLength; offset += 65_536) {
      crypto.getRandomValues(random.subarray(offset, Math.min(offset + 65_536, random.byteLength)));
    }
    const oversized = sampleOffer({
      checkpoint: {
        ...sampleOffer().checkpoint,
        serializedContext: { blob: random },
      },
    });

    await expect(writeHandoffOffer(world, oversized)).resolves.toBe("skipped");
    expect(write).not.toHaveBeenCalled();
  });

  it("returns uncertain without throwing when streams.write fails", async () => {
    const { world, write } = createMemoryOfferWorld();
    write.mockRejectedValueOnce(new Error("transport timeout"));

    await expect(writeHandoffOffer(world, sampleOffer())).resolves.toBe("uncertain");
  });

  it("bounds reads on an empty open stream by timeoutMs and cancels the reader", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const world: OfferWorld = {
      streams: {
        get: vi.fn(
          async () =>
            new ReadableStream<Uint8Array>({
              cancel,
            }),
        ),
        write: vi.fn(),
      },
    };

    const read = readLatestHandoffOffer(world, {
      deploymentId: "dpl_old",
      runId: "wrun_old",
      timeoutMs: 40,
    });
    await vi.advanceTimersByTimeAsync(40);
    await expect(read).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("cancels an open stream read immediately when the cancel signal fires", async () => {
    const cancel = vi.fn();
    const controller = createLocalCancelController();
    const get = vi.fn(
      async () =>
        new ReadableStream<Uint8Array>({
          cancel,
        }),
    );
    const world: OfferWorld = {
      streams: {
        get,
        write: vi.fn(),
      },
    };

    const read = readLatestHandoffOffer(world, {
      deploymentId: "dpl_old",
      runId: "wrun_old",
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    controller.cancel();

    await expect(read).resolves.toBeUndefined();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it("bounds stalled encryption key resolution by timeoutMs", async () => {
    const { streams, world } = createMemoryOfferWorld();
    await writeHandoffOffer(world, sampleOffer());
    vi.useFakeTimers();
    const stalledWorld: OfferWorld = {
      getEncryptionKeyForRun: vi.fn(() => new Promise<Uint8Array | undefined>(() => {})),
      streams: {
        get: async (runId, name) =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const entry of streams.get(`${runId}:${name}`) ?? []) {
                controller.enqueue(entry);
              }
            },
          }),
        write: vi.fn(),
      },
    };

    const read = readLatestHandoffOffer(stalledWorld, {
      deploymentId: "dpl_old",
      runId: "wrun_old",
      timeoutMs: 40,
    });
    await vi.advanceTimersByTimeAsync(40);
    await expect(read).resolves.toBeUndefined();
  });

  it("rejects offers with mismatched sourceRunId", async () => {
    const { streams, world } = createMemoryOfferWorld();
    await writeHandoffOffer(world, sampleOffer({ sourceRunId: "wrun_other" }));
    const written = streams.get(`wrun_other:${handoffOfferStreamName("wrun_other")}`)!;
    streams.set(`wrun_old:${handoffOfferStreamName("wrun_old")}`, written);

    await expect(
      readLatestHandoffOffer(world, {
        deploymentId: "dpl_old",
        runId: "wrun_old",
        timeoutMs: 500,
      }),
    ).resolves.toBeUndefined();
  });
});
