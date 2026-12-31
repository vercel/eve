import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { mediaTypeForPath } from "../media.ts";
import { normalizeStorageKey, normalizeStoragePrefix } from "./key.ts";
import type { VideoStorage, VideoStorageListEntry } from "./types.ts";

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Configuration options for {@link localDisk}. */
export interface LocalDiskVideoStorageOptions {
  /** Root directory where videos are stored. Defaults to a temporary `eve-videos` directory. */
  readonly directory?: string;
  /** Optional `http://` or `https://` base URL exposed for stored files. */
  readonly publicBaseUrl?: string;
}

/** Creates a local filesystem video storage adapter with atomic writes. */
export function localDisk(options: LocalDiskVideoStorageOptions = {}): VideoStorage {
  if (options.directory !== undefined && !options.directory.trim())
    throw new TypeError("Local disk directory cannot be empty.");
  const isDefaultRoot = options.directory === undefined;
  const root = isDefaultRoot ? resolve(join(tmpdir(), "eve-videos")) : resolve(options.directory!);
  let publicBaseUrl: string | undefined;
  if (options.publicBaseUrl !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(options.publicBaseUrl);
    } catch {
      throw new TypeError(`Invalid publicBaseUrl "${options.publicBaseUrl}".`);
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.search ||
      parsed.hash
    ) {
      throw new TypeError(`Invalid publicBaseUrl "${options.publicBaseUrl}".`);
    }
    publicBaseUrl = parsed.toString().replace(/\/+$/, "");
  }
  const escapesRoot = (rel: string) =>
    rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);
  const targetFor = (rawKey: string) => {
    const key = normalizeStorageKey(rawKey);
    const target = resolve(root, ...key.split("/"));
    const rel = relative(root, target);
    if (!rel || escapesRoot(rel)) {
      throw new TypeError(`Video storage key "${rawKey}" escapes storage directory.`);
    }
    return { key, target };
  };
  const verifyRootDirectory = async (mode: {
    readonly allowMissing: boolean;
    readonly create: boolean;
  }): Promise<string | null> => {
    let created = false;
    let info;
    try {
      info = await lstat(root);
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      if (!mode.create) {
        if (mode.allowMissing) return null;
        throw error;
      }
      if (isDefaultRoot) {
        try {
          await mkdir(root, { mode: 0o700 });
          created = true;
        } catch (mkdirError) {
          if (isErrnoCode(mkdirError, "ENOENT")) {
            await mkdir(root, { mode: 0o700, recursive: true });
            created = true;
          } else if (!isErrnoCode(mkdirError, "EEXIST")) {
            throw mkdirError;
          }
        }
      } else {
        await mkdir(root, { mode: 0o700, recursive: true });
        created = true;
      }
      info = await lstat(root);
    }
    if (!info.isDirectory()) {
      throw new TypeError(`Video storage directory "${root}" must be a real directory.`);
    }
    if (typeof process.getuid === "function") {
      if (info.uid !== process.getuid()) {
        throw new Error(`Video storage directory "${root}" is not owned by the current user.`);
      }
      if ((isDefaultRoot || created) && (info.mode & 0o077) !== 0) {
        await chmod(root, 0o700);
        const tightened = await lstat(root);
        if (
          !tightened.isDirectory() ||
          tightened.uid !== process.getuid() ||
          (tightened.mode & 0o077) !== 0
        ) {
          throw new Error(`Video storage directory "${root}" must have private 0700 permissions.`);
        }
      }
    }
    return await realpath(root);
  };
  const resolveContainedDirectory = async (
    realRoot: string,
    segments: readonly string[],
    mode: {
      readonly allowMissing: boolean;
      readonly createDirs: boolean;
      readonly rawLabel: string;
    },
  ): Promise<string | null> => {
    let current = realRoot;
    for (const segment of segments) {
      current = join(current, segment);
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error;
        if (!mode.createDirs) {
          if (mode.allowMissing) return null;
          throw error;
        }
        try {
          await mkdir(current, { mode: 0o700 });
        } catch (mkdirError) {
          if (!isErrnoCode(mkdirError, "EEXIST")) throw mkdirError;
        }
        info = await lstat(current);
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new TypeError(
          `Video storage key "${mode.rawLabel}" escapes storage directory via symbolic link.`,
        );
      }
    }
    const dirReal = await realpath(current);
    if (dirReal !== realRoot) {
      const rel = relative(realRoot, dirReal);
      if (!rel || escapesRoot(rel)) {
        throw new TypeError(`Video storage key "${mode.rawLabel}" escapes storage directory.`);
      }
    }
    return dirReal;
  };
  const assertContainedFile = async (
    realRoot: string,
    candidate: string,
    rawKey: string,
    options: { readonly allowMissing: boolean },
  ): Promise<string | null> => {
    let info;
    try {
      info = await lstat(candidate);
    } catch (error) {
      if (options.allowMissing && isErrnoCode(error, "ENOENT")) return null;
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new TypeError(
        `Video storage key "${rawKey}" escapes storage directory via symbolic link.`,
      );
    }
    const realTarget = await realpath(candidate);
    const rel = relative(realRoot, realTarget);
    if (!rel || escapesRoot(rel)) {
      throw new TypeError(`Video storage key "${rawKey}" escapes storage directory.`);
    }
    return realTarget;
  };

  return {
    async put({ key: rawKey, data, mediaType, signal }) {
      signal.throwIfAborted();
      const { key, target } = targetFor(rawKey);
      const realRoot = (await verifyRootDirectory({ allowMissing: false, create: true }))!;
      const parts = key.split("/");
      const dirReal = (await resolveContainedDirectory(realRoot, parts.slice(0, -1), {
        allowMissing: false,
        createDirs: true,
        rawLabel: rawKey,
      }))!;
      const realTarget = join(dirReal, parts[parts.length - 1]!);
      await assertContainedFile(realRoot, realTarget, rawKey, { allowMissing: true });
      const tmp = join(dirReal, `.tmp-${randomUUID()}`);
      try {
        await writeFile(tmp, data, { mode: 0o600, signal });
        signal.throwIfAborted();
        await rename(tmp, realTarget);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
      return {
        key,
        path: target,
        mediaType,
        bytes: data.byteLength,
        ...(publicBaseUrl && { url: `${publicBaseUrl}/${key}`, visibility: "public" as const }),
      };
    },
    async get({ key: rawKey, signal }) {
      signal.throwIfAborted();
      const { key } = targetFor(rawKey);
      const realRoot = await verifyRootDirectory({ allowMissing: true, create: false });
      if (realRoot === null) return null;
      const parts = key.split("/");
      const dirReal = await resolveContainedDirectory(realRoot, parts.slice(0, -1), {
        allowMissing: true,
        createDirs: false,
        rawLabel: rawKey,
      });
      if (dirReal === null) return null;
      const realTarget = await assertContainedFile(
        realRoot,
        join(dirReal, parts[parts.length - 1]!),
        rawKey,
        { allowMissing: true },
      );
      if (realTarget === null) return null;
      try {
        const flags =
          process.platform === "win32"
            ? constants.O_RDONLY
            : constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
        const handle = await open(realTarget, flags);
        let buf: Buffer;
        try {
          const openedInfo = await handle.stat();
          if (!openedInfo.isFile()) {
            throw new TypeError(
              `Video storage key "${rawKey}" escapes storage directory via symbolic link.`,
            );
          }
          buf = await handle.readFile({ signal });
        } finally {
          await handle.close();
        }
        const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        return {
          key,
          data,
          mediaType: mediaTypeForPath(key) ?? "application/octet-stream",
          bytes: data.byteLength,
        };
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) return null;
        if (isErrnoCode(error, "ELOOP")) {
          throw new TypeError(
            `Video storage key "${rawKey}" escapes storage directory via symbolic link.`,
          );
        }
        throw error;
      }
    },
    async delete({ key: rawKey, signal }) {
      signal.throwIfAborted();
      const { key } = targetFor(rawKey);
      const realRoot = await verifyRootDirectory({ allowMissing: true, create: false });
      if (realRoot === null) return;
      const parts = key.split("/");
      const dirReal = await resolveContainedDirectory(realRoot, parts.slice(0, -1), {
        allowMissing: true,
        createDirs: false,
        rawLabel: rawKey,
      });
      if (dirReal === null) return;
      const realTarget = await assertContainedFile(
        realRoot,
        join(dirReal, parts[parts.length - 1]!),
        rawKey,
        { allowMissing: true },
      );
      if (realTarget === null) return;
      await rm(realTarget, { force: true });
    },
    async list({ prefix, limit, cursor, signal }) {
      signal.throwIfAborted();
      const maxEntries = limit ?? 1000;
      if (!Number.isInteger(maxEntries) || maxEntries <= 0)
        throw new RangeError("limit must be a positive integer.");
      const normPrefix = prefix !== undefined ? normalizeStoragePrefix(prefix) : "";
      let dirSegs: string[] = [];
      if (normPrefix) {
        const trailing = normPrefix.endsWith("/");
        const segs = (trailing ? normPrefix.slice(0, -1) : normPrefix).split("/");
        dirSegs = trailing ? segs : segs.slice(0, -1);
        if (dirSegs.length > 0) {
          const candidate = resolve(root, ...dirSegs);
          if (escapesRoot(relative(root, candidate))) {
            throw new TypeError(`Video storage prefix "${prefix}" escapes storage directory.`);
          }
        }
      }
      const realRoot = await verifyRootDirectory({ allowMissing: true, create: false });
      if (realRoot === null) return { entries: [], hasMore: false };
      const startDir =
        dirSegs.length > 0
          ? await resolveContainedDirectory(realRoot, dirSegs, {
              allowMissing: true,
              createDirs: false,
              rawLabel: prefix ?? "",
            })
          : realRoot;
      if (startDir === null) return { entries: [], hasMore: false };
      const collected: { readonly key: string; readonly fullPath: string }[] = [];
      const walk = async (dir: string): Promise<void> => {
        signal.throwIfAborted();
        let dirents;
        try {
          dirents = await readdir(dir, { withFileTypes: true });
        } catch (error) {
          if (isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR")) {
            return;
          }
          throw error;
        }
        for (const dirent of dirents) {
          signal.throwIfAborted();
          if (dirent.name.startsWith(".tmp-") || dirent.isSymbolicLink()) continue;
          const fullPath = join(dir, dirent.name);
          if (dirent.isDirectory()) {
            await walk(fullPath);
          } else if (dirent.isFile()) {
            const rel = relative(realRoot, fullPath);
            if (!rel || escapesRoot(rel)) continue;
            const key = sep === "/" ? rel : rel.split(sep).join("/");
            if (!normPrefix || key.startsWith(normPrefix)) collected.push({ key, fullPath });
          }
        }
      };
      await walk(startDir);
      collected.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const afterCursor = cursor ? collected.filter((item) => item.key > cursor) : collected;
      const page = afterCursor.slice(0, maxEntries);
      const hasMore = afterCursor.length > maxEntries;
      const nextCursor = hasMore ? page[page.length - 1]?.key : undefined;
      const entries: VideoStorageListEntry[] = [];
      for (const item of page) {
        signal.throwIfAborted();
        try {
          const info = await lstat(item.fullPath);
          if (!info.isFile()) continue;
          entries.push({
            key: item.key,
            ...(publicBaseUrl && { url: `${publicBaseUrl}/${item.key}` }),
            bytes: info.size,
            uploadedAt: info.mtime.toISOString(),
          });
        } catch (error) {
          if (isErrnoCode(error, "ENOENT")) continue;
          throw error;
        }
      }
      return {
        entries,
        ...(nextCursor !== undefined && { cursor: nextCursor }),
        hasMore,
      };
    },
  };
}
