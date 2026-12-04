import { runInternalCommand } from "#execution/sandbox/internal-shell.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

/** The largest file, in UTF-8 bytes, a store saves. */
export const MAX_SAVED_BYTES = 10 * 1024 * 1024;
const MAX_DIRECTORY_BYTES = 100 * 1024 * 1024;
const MAX_DIRECTORY_FILES = 100;
const MAX_LISTING_BYTES = 64 * 1024;

export interface SavedFile {
  readonly bytes: number;
  readonly modified: number;
  readonly path: string;
}

/**
 * A sandbox directory eve saves files in for the model to read later. It holds at most 100 files
 * and 100 MB: a save that takes it over removes the oldest files.
 */
export interface SandboxFileStore {
  /** The files in the directory now. Throws when there are too many to list. */
  list(sandbox: SandboxSession): Promise<SavedFile[]>;
  /** Writes the file, then removes the oldest others until the directory is within its limits. */
  save(
    sandbox: SandboxSession,
    file: { readonly path: string; readonly text: string },
  ): Promise<void>;
}

/** `label` names what the directory holds in an error, for example `"tool results"`. */
export function sandboxFileStore(options: {
  readonly directory: string;
  readonly label: string;
}): SandboxFileStore {
  const { directory, label } = options;

  async function list(sandbox: SandboxSession): Promise<SavedFile[]> {
    const quoted = shellQuote(directory);
    const files = `find ${quoted} -maxdepth 1 -type f`;
    const { stdout } = await runInternalCommand(sandbox, {
      command: `(${files} -printf '%T@ %s %p\\n' 2>/dev/null || ${files} -exec sh -c 'stat -c "%Y %s %n" -- "$@" 2>/dev/null || stat -f "%m %z %N" -- "$@" 2>/dev/null' _ {} +) | head -c ${MAX_LISTING_BYTES}`,
    });
    if (Buffer.byteLength(stdout) >= MAX_LISTING_BYTES) {
      throw new Error(`too many saved ${label} to measure`);
    }
    const listed: SavedFile[] = [];
    for (const line of stdout.split("\n")) {
      const match = /^(\d+)(?:\.\d+)? (\d+) (.+)$/.exec(line);
      if (match === null || !match[3]!.startsWith(`${directory}/`)) continue;
      listed.push({ bytes: Number(match[2]), modified: Number(match[1]), path: match[3]! });
    }
    return listed;
  }

  async function evictOldest(sandbox: SandboxSession, keep: string): Promise<void> {
    const saved = await list(sandbox);
    if (!saved.some((entry) => entry.path === keep)) {
      throw new Error(`could not measure the saved ${label}`);
    }
    let bytes = saved.reduce((total, entry) => total + entry.bytes, 0);
    let files = saved.length;
    const oldestFirst = saved
      .filter((entry) => entry.path !== keep)
      .sort((a, b) => a.modified - b.modified || (a.path < b.path ? -1 : 1));
    for (const entry of oldestFirst) {
      if (bytes <= MAX_DIRECTORY_BYTES && files <= MAX_DIRECTORY_FILES) return;
      await sandbox.removePath({ force: true, path: entry.path });
      bytes -= entry.bytes;
      files -= 1;
    }
  }

  return {
    list,
    async save(sandbox, file) {
      await sandbox.writeTextFile({ content: file.text, path: file.path });
      await evictOldest(sandbox, file.path).catch(async (error: unknown) => {
        await sandbox.removePath({ force: true, path: file.path });
        throw error;
      });
    },
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
