import { beforeEach, describe, expect, it, vi } from "vitest";

const getRun = vi.hoisted(() => vi.fn());
vi.mock("#hosts/workflow/world.js", () => ({ getRun, getWorld: vi.fn() }));

import { readLatestRunNamespaceValue } from "#hosts/workflow/run-storage.js";

describe("readLatestRunNamespaceValue", () => {
  beforeEach(() => getRun.mockReset());

  it("stops at the captured tailIndex on an open unclosed stream", async () => {
    let cancelled = false;
    const records = [
      { active: true, callId: "call-1", name: "helper" },
      { active: true, callId: "call-1", childSessionId: "child-1", name: "helper" },
    ];
    let index = 0;
    const readable = Object.assign(
      new ReadableStream<unknown>({
        cancel() {
          cancelled = true;
        },
        pull(controller) {
          if (index < records.length) {
            controller.enqueue(records[index++]!);
          }
        },
      }),
      { getTailIndex: async () => records.length - 1 },
    );
    getRun.mockReturnValue({ getReadable: () => readable });

    const value = await readLatestRunNamespaceValue("wrun_parent", "eve.remote-reply.secret");

    expect(value).toEqual(records[1]);
    expect(cancelled).toBe(true);
  });

  it("returns undefined without reading when the namespace stream is empty", async () => {
    let pulled = false;
    const readable = Object.assign(
      new ReadableStream<unknown>(
        {
          pull() {
            pulled = true;
          },
        },
        { highWaterMark: 0 },
      ),
      { getTailIndex: async () => -1 },
    );
    getRun.mockReturnValue({ getReadable: () => readable });

    await expect(
      readLatestRunNamespaceValue("wrun_empty", "eve.remote-reply.missing"),
    ).resolves.toBe(undefined);
    expect(pulled).toBe(false);
  });
});
