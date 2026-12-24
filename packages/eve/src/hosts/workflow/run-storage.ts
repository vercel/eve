import { getRun, getWorld } from "#hosts/workflow/world.js";

export async function assertSessionAnchorKeyAvailable(sessionId: string): Promise<void> {
  const world = await getWorld();
  if (world.getEncryptionKeyForRun === undefined) return;
  const { deploymentId } = await world.runs.get(sessionId, { resolveData: "none" });
  await world.getEncryptionKeyForRun(sessionId, { deploymentId });
}

export async function getWorldDeploymentId(): Promise<string> {
  return await (await getWorld()).getDeploymentId();
}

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

export async function readLatestRunNamespaceValue(
  runId: string,
  namespace: string,
): Promise<unknown> {
  const stream = getRun(runId).getReadable<unknown>({ namespace });
  try {
    if ((await stream.getTailIndex()) < 0) return undefined;
    const reader = stream.getReader();
    let latest: unknown;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        latest = chunk.value;
      }
    } finally {
      reader.releaseLock();
    }
    return latest;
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
