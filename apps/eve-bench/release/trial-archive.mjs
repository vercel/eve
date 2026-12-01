// Safe extraction of trial archives pulled out of a sandbox using `tar` + bounded `gunzipSync`.
// Expansion is bounded, only plain files and directories are extracted, every member path is
// validated before anything touches disk, and extraction replaces `destination` atomically.
import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Parser } from "tar";

export const MAX_EXPANDED_BYTES = 256 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 10_000;

export class ArchiveRejectedError extends Error {
  constructor(reason) {
    super(reason);
    this.name = "ArchiveRejectedError";
  }
}

/** Decompresses with a hard output cap; a bomb surfaces as a rejection, not a crash. */
export function inflateArchive(archive) {
  try {
    return gunzipSync(archive, { maxOutputLength: MAX_EXPANDED_BYTES });
  } catch (error) {
    if (error instanceof RangeError || error?.code === "ERR_BUFFER_TOO_LARGE") {
      throw new ArchiveRejectedError(`expanded size exceeds ${MAX_EXPANDED_BYTES} bytes`);
    }
    throw new ArchiveRejectedError("archive is not valid gzip");
  }
}

/**
 * Validates one member path against the expected `<task>/<attempt>/...` layout and returns the
 * relative path below `<task>/<attempt>`, or null for the two layout directories themselves.
 */
export function memberRelativePath(path, task) {
  const [root, attempt, ...members] = path.replace(/\/$/u, "").split("/");
  if (
    !root ||
    root !== task ||
    path.includes("\0") ||
    [".", ".."].includes(root) ||
    (attempt !== undefined && !/^\d+$/u.test(attempt)) ||
    members.some((member) => !member || member === "." || member === "..")
  )
    throw new ArchiveRejectedError(`unsafe archive member: ${path}`);
  return members.length ? members.join("/") : null;
}

/**
 * Extracts a trial archive into `destination`, replacing it atomically, and returns how many
 * link or special members were skipped. Rejections throw `ArchiveRejectedError` and leave no
 * partial output.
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
      await writeFile(target, entry.content, { flag: "wx", mode: 0o644 });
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

function readEntries(buffer, task) {
  return new Promise((resolve, reject) => {
    const entries = [];
    let count = 0;
    let skipped = 0;
    let failed = false;
    const fail = (error) => {
      if (failed) return;
      failed = true;
      reject(
        error instanceof ArchiveRejectedError
          ? error
          : new ArchiveRejectedError(error?.message ?? "malformed tar archive"),
      );
    };
    const parser = new Parser({
      strict: true,
      onReadEntry(entry) {
        if (failed) return void entry.resume();
        try {
          if (++count > MAX_ARCHIVE_ENTRIES)
            throw new ArchiveRejectedError(`more than ${MAX_ARCHIVE_ENTRIES} entries`);
          const relative = memberRelativePath(entry.path, task);
          if (entry.type === "File" && relative !== null) {
            const chunks = [];
            entry.on("data", (chunk) => chunks.push(chunk));
            entry.on("end", () =>
              entries.push({ type: "File", relative, content: Buffer.concat(chunks) }),
            );
            return;
          }
          if (entry.type === "Directory") {
            if (relative !== null) entries.push({ type: "Directory", relative });
          } else if (entry.type !== "File") skipped++;
        } catch (error) {
          entry.resume();
          return fail(error);
        }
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
