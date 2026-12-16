import { runInternalCommand } from "#sandbox/runtime/internal-shell.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

export const MAX_SAVED_BYTES = 10 * 1024 * 1024;
const MAX_DIRECTORY_BYTES = 100 * 1024 * 1024;
const MAX_DIRECTORY_FILES = 100;
const MAX_LISTING_BYTES = 64 * 1024;

export interface SavedFile {
  readonly bytes: number;
  readonly modified: number;
  readonly path: string;
}

export interface SandboxFileStore {
  list(sandbox: SandboxSession): Promise<SavedFile[]>;
  save(
    sandbox: SandboxSession,
    file: { readonly path: string; readonly text: string },
  ): Promise<readonly string[]>;
}

export function sandboxFileStore(options: {
  readonly directory: string;
  readonly label: string;
}): SandboxFileStore {
  const { directory, label } = options;
  const prefix = directory.endsWith("/") ? directory : `${directory}/`;

  async function list(sandbox: SandboxSession): Promise<SavedFile[]> {
    const quoted = shellQuote(directory);
    const files = `find ${quoted} -maxdepth 1 -type f`;
    const { exitCode, stdout } = await runInternalCommand(sandbox, {
      readOnly: true,
      command: `[ -d ${quoted} ] || exit 0; (${files} -printf '%T@ %s %p\\n' 2>/dev/null || ${files} -exec sh -c 'stat -c "%Y %s %n" -- "$@" 2>/dev/null || stat -f "%m %z %N" -- "$@" 2>/dev/null' _ {} +) | head -c ${MAX_LISTING_BYTES}`,
    });
    if (exitCode !== 0) {
      throw new Error(`could not measure the saved ${label}`);
    }
    if (Buffer.byteLength(stdout) >= MAX_LISTING_BYTES) {
      throw new Error(`too many saved ${label} to measure`);
    }
    const listed: SavedFile[] = [];
    for (const line of stdout.split("\n")) {
      const match = /^(\d+)(?:\.\d+)? (\d+) (.+)$/.exec(line);
      if (match === null || !match[3]!.startsWith(prefix)) continue;
      listed.push({ bytes: Number(match[2]), modified: Number(match[1]), path: match[3]! });
    }
    return listed;
  }

  async function evictOldest(sandbox: SandboxSession, keep: string): Promise<string[]> {
    const evicted: string[] = [];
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
      if (bytes <= MAX_DIRECTORY_BYTES && files <= MAX_DIRECTORY_FILES) break;
      await sandbox.removePath({ force: true, path: entry.path });
      evicted.push(entry.path);
      bytes -= entry.bytes;
      files -= 1;
    }
    return evicted;
  }

  return {
    list,
    async save(sandbox, file) {
      await sandbox.writeTextFile({ content: file.text, path: file.path });
      return await evictOldest(sandbox, file.path).catch(async (error: unknown) => {
        await sandbox.removePath({ force: true, path: file.path });
        throw error;
      });
    },
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
