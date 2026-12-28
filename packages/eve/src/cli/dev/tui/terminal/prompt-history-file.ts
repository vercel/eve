import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { appendFile, chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { MAX_PROMPT_HISTORY } from "./line-editor.js";

export const PROMPT_HISTORY_DIR_MODE = 0o700;
export const PROMPT_HISTORY_FILE_MODE = 0o600;
export const MAX_PROMPT_HISTORY_READ_BYTES = 512 * 1024;
export const COMPACT_PROMPT_HISTORY_LINES = MAX_PROMPT_HISTORY * 2;
export const MAX_PERSISTED_PROMPT_CHARS = 32_768;

export interface PromptHistoryLoadResult {
  readonly entries: readonly string[];
  readonly existed: boolean;
  readonly needsCompaction: boolean;
  readonly lineCount: number;
  readonly byteCount: number;
}

export function defaultPromptHistoryPath(): string {
  const stateHome = process.env.XDG_STATE_HOME?.trim();
  const base = stateHome && stateHome.length > 0 ? stateHome : join(homedir(), ".local", "state");
  return join(base, "eve", "tui-history.jsonl");
}

function readTailUtf8(
  filePath: string,
  maxBytes: number,
): {
  readonly raw: string;
  readonly size: number;
  readonly truncated: boolean;
} {
  const fd = openSync(filePath, "r");
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return { raw: "", size: 0, truncated: false };
    const readLength = Math.min(size, maxBytes);
    const offset = size - readLength;
    const buffer = Buffer.allocUnsafe(readLength);
    let totalRead = 0;
    while (totalRead < readLength) {
      const bytes = readSync(fd, buffer, totalRead, readLength - totalRead, offset + totalRead);
      if (bytes === 0) break;
      totalRead += bytes;
    }
    return {
      raw: buffer.subarray(0, totalRead).toString("utf8"),
      size,
      truncated: offset > 0,
    };
  } finally {
    closeSync(fd);
  }
}

export function loadPromptHistoryFile(
  filePath: string,
  maxReadBytes = MAX_PROMPT_HISTORY_READ_BYTES,
): PromptHistoryLoadResult {
  try {
    const { raw, size, truncated } = readTailUtf8(filePath, maxReadBytes);
    let content = raw;
    if (truncated) {
      const firstNewline = content.indexOf("\n");
      content = firstNewline === -1 ? "" : content.slice(firstNewline + 1);
    }
    const entries: string[] = [];
    let nonEmptyLines = 0;
    for (const line of content.split("\n")) {
      if (line.length === 0) continue;
      nonEmptyLines += 1;
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed === "string" && parsed.trim().length > 0) entries.push(parsed);
      } catch {
        continue;
      }
    }
    return {
      entries: entries.slice(-MAX_PROMPT_HISTORY),
      existed: true,
      needsCompaction: truncated || nonEmptyLines > MAX_PROMPT_HISTORY || size > maxReadBytes,
      lineCount: nonEmptyLines,
      byteCount: size,
    };
  } catch {
    return {
      entries: [],
      existed: false,
      needsCompaction: false,
      lineCount: 0,
      byteCount: 0,
    };
  }
}

export class PromptHistoryFileWriter {
  readonly #filePath: string;
  readonly #compactLines: number;
  readonly #maxBytes: number;
  #lineCount: number;
  #byteCount: number;
  #dirSecured = false;
  #queue: Promise<void> = Promise.resolve();

  constructor(
    filePath: string,
    initial: PromptHistoryLoadResult,
    options?: {
      readonly compactLines?: number;
      readonly maxBytes?: number;
    },
  ) {
    this.#filePath = filePath;
    this.#lineCount = initial.lineCount;
    this.#byteCount = initial.byteCount;
    this.#compactLines = options?.compactLines ?? COMPACT_PROMPT_HISTORY_LINES;
    this.#maxBytes = options?.maxBytes ?? MAX_PROMPT_HISTORY_READ_BYTES;

    if (initial.existed) {
      if (initial.needsCompaction) {
        this.#enqueue(() => this.#rewriteAtomic(initial.entries));
      } else {
        this.#enqueue(() => this.#secureExistingPermissions());
      }
    }
  }

  append(entry: string, snapshot: readonly string[]): void {
    if (entry.length > MAX_PERSISTED_PROMPT_CHARS) return;
    const line = `${JSON.stringify(entry)}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");
    const boundedSnapshot = snapshot
      .filter((item) => item.length <= MAX_PERSISTED_PROMPT_CHARS)
      .slice(-MAX_PROMPT_HISTORY);
    this.#enqueue(async () => {
      if (
        this.#lineCount + 1 >= this.#compactLines ||
        this.#byteCount + lineBytes > this.#maxBytes
      ) {
        await this.#rewriteAtomic(boundedSnapshot);
        return;
      }
      await this.#ensureDir();
      await appendFile(this.#filePath, line, {
        encoding: "utf8",
        mode: PROMPT_HISTORY_FILE_MODE,
      });
      await chmod(this.#filePath, PROMPT_HISTORY_FILE_MODE).catch(() => undefined);
      this.#lineCount += 1;
      this.#byteCount += lineBytes;
    });
  }

  flush(): Promise<void> {
    return this.#queue;
  }

  #enqueue(task: () => Promise<void>): void {
    this.#queue = this.#queue.then(task).catch(() => undefined);
  }

  async #ensureDir(): Promise<void> {
    if (this.#dirSecured) return;
    const dir = dirname(this.#filePath);
    await mkdir(dir, { recursive: true, mode: PROMPT_HISTORY_DIR_MODE });
    await chmod(dir, PROMPT_HISTORY_DIR_MODE).catch(() => undefined);
    this.#dirSecured = true;
  }

  async #secureExistingPermissions(): Promise<void> {
    await chmod(dirname(this.#filePath), PROMPT_HISTORY_DIR_MODE).catch(() => undefined);
    this.#dirSecured = true;
    await chmod(this.#filePath, PROMPT_HISTORY_FILE_MODE).catch(() => undefined);
  }

  async #rewriteAtomic(entries: readonly string[]): Promise<void> {
    await this.#ensureDir();
    const bounded = entries
      .filter((item) => item.length <= MAX_PERSISTED_PROMPT_CHARS)
      .slice(-MAX_PROMPT_HISTORY);
    const payload = bounded.map((item) => `${JSON.stringify(item)}\n`).join("");
    const tmpPath = join(
      dirname(this.#filePath),
      `.tui-history.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(tmpPath, payload, {
        encoding: "utf8",
        flag: "wx",
        mode: PROMPT_HISTORY_FILE_MODE,
      });
      await chmod(tmpPath, PROMPT_HISTORY_FILE_MODE).catch(() => undefined);
      await rename(tmpPath, this.#filePath);
      this.#lineCount = bounded.length;
      this.#byteCount = Buffer.byteLength(payload, "utf8");
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined);
      throw error;
    }
  }
}
