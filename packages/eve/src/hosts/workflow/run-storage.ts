import { getRun } from "#hosts/workflow/world.js";

export async function readFirstRunNamespaceValue(
  runId: string,
  namespace: string,
): Promise<unknown> {
  const stream = getRun(runId).getReadable<unknown>({ namespace });
  try {
    if ((await stream.getTailIndex()) < 0) return undefined;
    const reader = stream.getReader();
    const first = await reader.read();
    reader.releaseLock();
    return first.done ? undefined : first.value;
  } finally {
    await stream.cancel().catch(() => {});
  }
}

export async function writeRunNamespaceValue(
  runId: string,
  namespace: string,
  value: unknown,
): Promise<void> {
  const writer = getRun(runId).getWritable<unknown>({ namespace }).getWriter();
  try {
    await writer.write(value);
  } finally {
    writer.releaseLock();
  }
}
