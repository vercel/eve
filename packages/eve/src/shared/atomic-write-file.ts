import { chmod, rm, writeFile } from "node:fs/promises";

import { renameWithTransientBusyRetry } from "#shared/rename-with-retry.js";

export interface AtomicWriteFileOptions {
  readonly mode?: number;
}

export async function atomicWriteFile(
  targetPath: string,
  contents: string | Buffer | Uint8Array,
  options?: AtomicWriteFileOptions,
): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now().toString(36)}`;
  const mode = options?.mode;
  await writeFile(tmpPath, contents, mode === undefined ? undefined : { mode });
  try {
    if (mode !== undefined && process.platform !== "win32") {
      await chmod(tmpPath, mode);
    }
    await renameWithTransientBusyRetry(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
