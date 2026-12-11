import type { SandboxSession } from "#shared/sandbox-session.js";
import { streamToBuffer } from "#sandbox/runtime/stream-utils.js";

export interface BoundedRead {
  readonly bytes: Buffer;
  readonly overflowed: boolean;
}

export async function readSandboxFileBounded(
  sandbox: Pick<SandboxSession, "readFile">,
  path: string,
  maxBytes: number,
): Promise<BoundedRead | null> {
  const stream = await sandbox.readFile({ path });
  if (stream === null) return null;
  let overflowed = false;
  const bytes = await streamToBuffer(stream, {
    maxBytes,
    onOverflow: () => {
      overflowed = true;
    },
  });
  return { bytes, overflowed };
}
