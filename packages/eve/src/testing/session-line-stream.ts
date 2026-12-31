import { registerSessionLineStore } from "#execution/hosts.js";
import { linesOf } from "#protocol/session-lines.js";

export async function withSessionLineStream<T>(
  sessionId: string,
  events: Parameters<typeof linesOf>[0],
  fn: () => Promise<T>,
): Promise<T> {
  const encoded = linesOf(events, "2026-12-24T00:00:00.000Z").map((line) =>
    new TextEncoder().encode(`${JSON.stringify(line)}\n`),
  );
  const unregister = registerSessionLineStore(sessionId, {
    assertReadable: async () => {},
    readable: (_id, startIndex = 0) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of encoded.slice(startIndex)) controller.enqueue(chunk);
          controller.close();
        },
      }),
    tail: async () => encoded.length - 1,
  });
  try {
    return await fn();
  } finally {
    unregister();
  }
}
