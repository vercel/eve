import { installedDurableHost } from "#execution/hosts.js";
import { streamSessionLines } from "#execution/session-event-stream.js";
import { encodeLineBytes } from "#protocol/session-events/envelope.js";
import { eventsOfLine } from "#protocol/session-lines.js";
import { isOwnerDeploymentDeletedError } from "#hosts/workflow/runtime/owner-deployment-deleted.js";
import { getRun } from "#hosts/workflow/runtime/runtime.js";

export async function appendSessionLine(sessionId: string, bytes: Uint8Array): Promise<void> {
  const ops: Promise<void>[] = [];
  const writer = getRun(sessionId).getWritable<Uint8Array>({ ops }).getWriter();
  try {
    await writer.write(bytes);
  } finally {
    writer.releaseLock();
  }
  await Promise.all(ops);
}

async function failureAtTail(sessionId: string, bytes: Uint8Array): Promise<boolean> {
  for await (const { line, position } of streamSessionLines(sessionId, {
    follow: false,
    startIndex: -1,
  })) {
    if (
      line === undefined ||
      !("facts" in line) ||
      Buffer.compare(encodeLineBytes(line), bytes) !== 0
    )
      return false;
    return eventsOfLine(line, position, line.at).some(
      (event) =>
        (event.type === "turn.settled" || event.type === "session.ended") &&
        event.data.outcome === "failed" &&
        event.data.error?.id !== undefined,
    );
  }
  return false;
}

export async function withConfirmedFailureWrites<T>(
  sessionId: string,
  sessionWritable: WritableStream<Uint8Array>,
  publish: (stream: WritableStream<Uint8Array>) => Promise<T>,
): Promise<T> {
  const host = installedDurableHost();
  if (sessionId === "" || host?.name !== "workflow" || host.stepAttempt() === undefined)
    return await publish(sessionWritable);

  let lastWrite: Promise<void> | undefined;
  const result = await publish(
    new WritableStream<Uint8Array>({
      write(bytes) {
        lastWrite = appendSessionLine(sessionId, bytes).catch(async (error: unknown) => {
          if (!(await failureAtTail(sessionId, bytes).catch(() => false))) throw error;
        });
        return lastWrite;
      },
      close: () => sessionWritable.close(),
    }),
  );
  await lastWrite?.catch((error: unknown) => {
    if (!isOwnerDeploymentDeletedError(error)) throw error;
  });
  return result;
}
