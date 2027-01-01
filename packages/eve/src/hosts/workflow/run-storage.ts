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

async function readRunNamespaceValue(
  runId: string,
  namespace: string,
  latest: boolean,
): Promise<unknown> {
  const stream = getRun(runId).getReadable<unknown>({ namespace });
  try {
    const tailIndex = await stream.getTailIndex();
    if (tailIndex < 0) return undefined;
    const reader = stream.getReader();
    const limit = latest ? tailIndex : 0;
    let value: unknown;
    try {
      for (let index = 0; index <= limit; index++) {
        const chunk = await reader.read();
        if (chunk.done) break;
        value = chunk.value;
      }
    } finally {
      reader.releaseLock();
    }
    return value;
  } finally {
    await stream.cancel().catch(() => {});
  }
}

export async function readFirstRunNamespaceValue(
  runId: string,
  namespace: string,
): Promise<unknown> {
  return await readRunNamespaceValue(runId, namespace, false);
}

export async function readLatestRunNamespaceValue(
  runId: string,
  namespace: string,
): Promise<unknown> {
  return await readRunNamespaceValue(runId, namespace, true);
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
