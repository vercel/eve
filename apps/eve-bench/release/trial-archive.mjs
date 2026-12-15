// Safe extraction of trial archives pulled out of a sandbox using `tar` + bounded `gunzipSync`.
// Expansion is bounded, only plain files and directories are extracted, every member path is
// validated before anything touches disk, and extraction replaces `destination` atomically.
import { randomBytes } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Parser } from "tar";

export const MAX_EXPANDED_BYTES = 256 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 10_000;
const segment = /^[^/\0]+$/u;

export class ArchiveRejectedError extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super(reason);
    this.name = "ArchiveRejectedError";
  }
}

/**
 * Decompresses with a hard output cap; a bomb surfaces as a rejection, not a crash.
 * @param {import("node:zlib").InputType} archive
 */
export function inflateArchive(archive) {
  try {
    return gunzipSync(archive, { maxOutputLength: MAX_EXPANDED_BYTES });
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (error instanceof RangeError || code === "ERR_BUFFER_TOO_LARGE") {
      throw new ArchiveRejectedError(`expanded size exceeds ${MAX_EXPANDED_BYTES} bytes`);
    }
    throw new ArchiveRejectedError("archive is not valid gzip");
  }
}

/**
 * Validates one member path against the expected `<task>/<attempt>/...` layout and returns the
 * relative path below `<task>/<attempt>`, or null for the two layout directories themselves.
 * @param {string} path
 * @param {string} task
 * @returns {string | null}
 */
export function memberRelativePath(path, task) {
  if (path.startsWith("/") || path.includes("\0"))
    throw new ArchiveRejectedError(`unsafe archive member: ${path}`);
  const parts = path
    .split("/")
    .filter((part, index, all) => !(part === "" && index === all.length - 1));
  if (
    parts.length === 0 ||
    parts.some((part) => part === "" || part === "." || part === ".." || !segment.test(part))
  ) {
    throw new ArchiveRejectedError(`unsafe archive member: ${path}`);
  }
  if (parts[0] !== task) throw new ArchiveRejectedError(`unsafe archive member: ${path}`);
  if (parts.length === 1) return null;
  if (!/^\d+$/u.test(parts[1] ?? ""))
    throw new ArchiveRejectedError(`unsafe archive member: ${path}`);
  return parts.length === 2 ? null : parts.slice(2).join("/");
}

/**
 * Extracts a trial archive into `destination`, replacing it atomically, and returns how many
 * link or special members were skipped. Rejections throw `ArchiveRejectedError` and leave no
 * partial output.
 * @param {import("node:zlib").InputType} archive
 * @param {{ readonly task: string; readonly destination: string }} options
 */
export async function extractTrialArchive(archive, { task, destination }) {
  const buffer = inflateArchive(archive);
  const { entries, skipped } = await readEntries(buffer, task);
  const partial = `${destination}.partial-${randomBytes(6).toString("hex")}`;
  try {
    await mkdir(partial, { recursive: true, mode: 0o755 });
    for (const entry of entries) {
      const target = join(partial, entry.relative);
      if (entry.type === "Directory") {
        await mkdir(target, { recursive: true, mode: 0o755 });
        continue;
      }
      await mkdir(dirname(target), { recursive: true, mode: 0o755 });
      const file = await open(target, "wx", 0o644);
      try {
        await file.writeFile(entry.content);
      } finally {
        await file.close();
      }
    }
    await rm(destination, { recursive: true, force: true });
    await mkdir(dirname(destination), { recursive: true });
    await rename(partial, destination);
    return { skipped };
  } catch (error) {
    await rm(partial, { recursive: true, force: true });
    throw error;
  }
}

/**
 * @typedef {{ type: "Directory"; relative: string } | { type: "File"; relative: string; content: Buffer }} ArchiveEntry
 */

/**
 * @param {Buffer} buffer
 * @param {string} task
 * @returns {Promise<{ entries: ArchiveEntry[]; skipped: number }>}
 */
function readEntries(buffer, task) {
  return new Promise((resolve, reject) => {
    /** @type {ArchiveEntry[]} */
    const entries = [];
    let count = 0;
    let skipped = 0;
    let failed = false;
    /** @param {unknown} error */
    const fail = (error) => {
      if (failed) return;
      failed = true;
      reject(
        error instanceof ArchiveRejectedError
          ? error
          : new ArchiveRejectedError(
              error instanceof Error ? error.message : "malformed tar archive",
            ),
      );
    };
    const parser = new Parser({
      strict: true,
      onReadEntry(entry) {
        if (failed) return void entry.resume();
        count += 1;
        if (count > MAX_ARCHIVE_ENTRIES) {
          entry.resume();
          return fail(new ArchiveRejectedError(`more than ${MAX_ARCHIVE_ENTRIES} entries`));
        }
        /** @type {string | null} */
        let rel;
        try {
          rel = memberRelativePath(entry.path, task);
        } catch (error) {
          entry.resume();
          return fail(error);
        }
        if (entry.type === "Directory") {
          if (rel !== null) entries.push({ type: "Directory", relative: rel });
          entry.resume();
          return;
        }
        if (entry.type === "File") {
          /** @type {Buffer[]} */
          const chunks = [];
          entry.on("data", (/** @type {Buffer | Uint8Array} */ chunk) =>
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
          );
          entry.on("end", () => {
            if (rel !== null)
              entries.push({ type: "File", relative: rel, content: Buffer.concat(chunks) });
          });
          return;
        }
        skipped += 1;
        entry.resume();
      },
    });
    parser.on("warn", (_code, message) => fail(new ArchiveRejectedError(message)));
    parser.on("error", fail);
    parser.on("end", () => {
      if (!failed) resolve({ entries, skipped });
    });
    parser.end(buffer);
  });
}
