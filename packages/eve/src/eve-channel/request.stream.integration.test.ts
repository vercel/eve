// @linux-only: in-memory stream catch-up handoff is OS-independent
import { expect, it, onTestFinished, vi } from "vitest";
import type { InternalSession } from "#channel/session.js";
import { followStreamLines, type FollowedLine } from "#client/open-stream.js";
import { rememberCurrentSession } from "#backcompat/v26/eve-channel-stream.js";
import { createSessionStreamResponse } from "#eve-channel/request.js";
import { registerSessionLineStore } from "#execution/hosts.js";
import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { readSessionRecords, readSessionStreamTailIndex } from "#execution/session-event-stream.js";

it.each([0, 1])(
  "follows live lines without waiting to retry after replaying %i lines",
  async (history) => {
    vi.useFakeTimers();
    const sessionId = `session_stream_handoff_${history}`;
    const store = createStoredLineStore(createMemoryStorage());
    const writer = store.open(sessionId).getWriter();
    const unregister = registerSessionLineStore(sessionId, store);
    const controller = new AbortController();
    onTestFinished(async () => {
      controller.abort();
      await writer.abort().catch(() => {});
      unregister();
      vi.restoreAllMocks();
      vi.useRealTimers();
    });
    rememberCurrentSession(sessionId);
    const session = {
      id: sessionId,
      getLineStream: async ({ startIndex }: { startIndex: number }) =>
        readSessionRecords(sessionId, startIndex),
      getStreamTailIndex: () => readSessionStreamTailIndex(sessionId),
    } as InternalSession;
    const starts: number[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const request = new Request(url, init);
      starts.push(Number(new URL(request.url).searchParams.get("startIndex") ?? "0"));
      return createSessionStreamResponse(request, session);
    });

    const encoder = new TextEncoder();
    const line = (deliveryId: string) => ({
      at: "2026-10-09T00:00:00.000Z",
      facts: [{ data: { deliveryId }, type: "delivery.admitted" }],
    });
    const append = (deliveryId: string) =>
      writer.write(encoder.encode(`${JSON.stringify(line(deliveryId))}\n`));
    if (history > 0) await append("history");
    const onCaughtUp = vi.fn();
    const received = (async () => {
      const lines: FollowedLine[] = [];
      for await (const item of followStreamLines({
        baseUrl: "https://eve.test",
        path: `/eve/v1/session/${sessionId}/stream`,
        resolveHeaders: async () => new Headers(),
        signal: controller.signal,
        startIndex: 0,
        onCaughtUp,
      })) {
        lines.push(item);
      }
      return lines;
    })();

    await vi.advanceTimersByTimeAsync(0);
    expect(onCaughtUp).toHaveBeenCalledOnce();
    expect(starts).toEqual([0, history]);
    await append("live");
    await writer.close();
    expect(await received).toEqual([
      ...(history > 0 ? [{ position: 0, line: line("history") }] : []),
      { position: history, line: line("live") },
    ]);
  },
);
