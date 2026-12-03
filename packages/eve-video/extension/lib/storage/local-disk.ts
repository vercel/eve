import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { mediaTypeForPath } from "../media.ts";
import { normalizeStorageKey, normalizeStoragePrefix } from "./key.ts";
import type { VideoStorage, VideoStorageListEntry } from "./types.ts";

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
  const root =
    options.directory === undefined
      ? resolve(join(tmpdir(), "eve-videos"))
      : resolve(options.directory);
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

  return {
    async put({ key: rawKey, data, mediaType, signal }) {
      signal.throwIfAborted();
      const { key, target } = targetFor(rawKey);
      await mkdir(dirname(target), { recursive: true });
      const tmp = join(dirname(target), `.tmp-${randomUUID()}`);
      try {
        await writeFile(tmp, data, { signal });
        signal.throwIfAborted();
        await rename(tmp, target);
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
      const { key, target } = targetFor(rawKey);
      try {
        const buf = await readFile(target, { signal });
        const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        return {
          key,
          data,
          mediaType: mediaTypeForPath(key) ?? "application/octet-stream",
          bytes: data.byteLength,
        };
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
      }
    },
    async delete({ key, signal }) {
      signal.throwIfAborted();
      await rm(targetFor(key).target, { force: true });
    },
    async list({ prefix, limit, cursor, signal }) {
      signal.throwIfAborted();
      const maxEntries = limit ?? 1000;
      if (!Number.isInteger(maxEntries) || maxEntries <= 0)
        throw new RangeError("limit must be a positive integer.");
      const normPrefix = prefix !== undefined ? normalizeStoragePrefix(prefix) : "";
      let startDir = root;
      if (normPrefix) {
        const trailing = normPrefix.endsWith("/");
        const segs = (trailing ? normPrefix.slice(0, -1) : normPrefix).split("/");
        const dirSegs = trailing ? segs : segs.slice(0, -1);
        if (dirSegs.length > 0) {
          const candidate = resolve(root, ...dirSegs);
          if (escapesRoot(relative(root, candidate))) {
            throw new TypeError(`Video storage prefix "${prefix}" escapes storage directory.`);
          }
          startDir = candidate;
        }
      }
      const collected: { readonly key: string; readonly fullPath: string }[] = [];
      const walk = async (dir: string): Promise<void> => {
        signal.throwIfAborted();
        let dirents;
        try {
          dirents = await readdir(dir, { withFileTypes: true });
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            (error.code === "ENOENT" || error.code === "ENOTDIR")
          ) {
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
            const rel = relative(root, fullPath);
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
          const info = await stat(item.fullPath);
          entries.push({
            key: item.key,
            ...(publicBaseUrl && { url: `${publicBaseUrl}/${item.key}` }),
            bytes: info.size,
            uploadedAt: info.mtime.toISOString(),
          });
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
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
