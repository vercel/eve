import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { writeAuthoredModuleCacheFile } from "#internal/authored-module-cache.js";

type VirtualEntry =
  | { readonly kind: "dir" }
  | { readonly kind: "file"; readonly content: string }
  | { readonly kind: "symlink"; readonly target: string };

const state = vi.hoisted(() => ({
  entries: new Map<string, VirtualEntry>(),
  onRename: undefined as ((from: string, to: string) => void) | undefined,
  onWrite: undefined as ((path: string, data: string) => void) | undefined,
}));

function errno(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function resolveEntry(path: string): VirtualEntry | undefined {
  let current = state.entries.get(path);
  let hops = 0;
  while (current?.kind === "symlink") {
    hops += 1;
    if (hops > 10) throw errno("ELOOP", `resolve '${path}'`);
    current = state.entries.get(current.target);
  }
  return current;
}

vi.mock("node:fs", () => ({
  lstatSync: (path: string) => {
    const entry = state.entries.get(path);
    if (entry === undefined) throw errno("ENOENT", `lstat '${path}'`);
    return {
      isFile: () => entry.kind === "file",
      isSymbolicLink: () => entry.kind === "symlink",
      mtimeMs: Date.now(),
      size: entry.kind === "file" ? Buffer.byteLength(entry.content) : 0,
    };
  },
  mkdirSync: (path: string) => {
    let current = path;
    while (true) {
      if (!state.entries.has(current)) state.entries.set(current, { kind: "dir" });
      const next = dirname(current);
      if (next === current) break;
      current = next;
    }
  },
  readFileSync: (path: string) => {
    const entry = resolveEntry(path);
    if (entry === undefined) throw errno("ENOENT", `open '${path}'`);
    if (entry.kind !== "file") throw errno("EISDIR", `read '${path}'`);
    return entry.content;
  },
  renameSync: (from: string, to: string) => {
    state.onRename?.(from, to);
    const source = state.entries.get(from);
    if (source === undefined) throw errno("ENOENT", `rename '${from}' -> '${to}'`);
    state.entries.set(to, source);
    state.entries.delete(from);
  },
  statSync: (path: string) => {
    const entry = resolveEntry(path);
    if (entry === undefined) throw errno("ENOENT", `stat '${path}'`);
    return {
      isFile: () => entry.kind === "file",
      isSymbolicLink: () => false,
      mtimeMs: Date.now(),
      size: entry.kind === "file" ? Buffer.byteLength(entry.content) : 0,
    };
  },
  unlinkSync: (path: string) => {
    if (!state.entries.delete(path)) throw errno("ENOENT", `unlink '${path}'`);
  },
  utimesSync: (path: string) => {
    if (resolveEntry(path) === undefined) throw errno("ENOENT", `utimes '${path}'`);
  },
  writeFileSync: (path: string, data: string) => {
    if (state.entries.get(dirname(path))?.kind !== "dir") {
      throw errno("ENOENT", `open '${path}'`);
    }
    state.onWrite?.(path, data);
    state.entries.set(path, { kind: "file", content: data });
  },
}));

afterEach(() => {
  state.entries.clear();
  state.onRename = undefined;
  state.onWrite = undefined;
});

function tempFiles(): string[] {
  return [...state.entries.keys()].filter((key) => key.endsWith(".tmp"));
}

describe("writeAuthoredModuleCacheFile", () => {
  it("never exposes the final path until rename on both the first write and the ENOENT retry", () => {
    const dir = join("/", "cache", "atomic-first-and-retry");
    const firstPath = join(dir, "first.mjs");
    const retryPath = join(dir, "retry.mjs");
    const directWrites: string[] = [];

    state.onWrite = (path) => {
      if (path === firstPath || path === retryPath) directWrites.push(path);
    };

    expect(writeAuthoredModuleCacheFile(dir, "first.mjs", "export default 1;\n")).toBe(firstPath);
    expect(state.entries.get(firstPath)).toEqual({ kind: "file", content: "export default 1;\n" });

    state.entries.clear();

    expect(writeAuthoredModuleCacheFile(dir, "retry.mjs", "export default 2;\n")).toBe(retryPath);
    expect(state.entries.get(retryPath)).toEqual({ kind: "file", content: "export default 2;\n" });
    expect(directWrites).toEqual([]);
    expect(tempFiles()).toEqual([]);
  });

  it("removes the temporary file and rethrows on a non-ENOENT write failure", () => {
    const dir = join("/", "cache", "write-failure");
    const target = join(dir, "bundle.mjs");

    state.onWrite = (path) => {
      if (path.startsWith(target)) {
        state.entries.set(path, { kind: "file", content: "partial" });
        throw errno("ENOSPC", `write '${path}'`);
      }
    };

    expect(() => writeAuthoredModuleCacheFile(dir, "bundle.mjs", "export default 1;\n")).toThrow(
      /ENOSPC/,
    );
    expect(state.entries.has(target)).toBe(false);
    expect(tempFiles()).toEqual([]);
  });

  it.each(["EPERM", "EACCES", "EBUSY", "EEXIST"])(
    "accepts a complete file published by a racing writer when rename fails with %s",
    (code) => {
      const dir = join("/", "cache", `concurrent-rename-${code}`);
      const target = join(dir, "bundle.mjs");
      const content = "export default 'ok ✓';\n";
      let renameAttempts = 0;

      state.onRename = (_from, to) => {
        if (to === target) {
          renameAttempts += 1;
          state.entries.set(target, { kind: "file", content });
          throw errno(code, `rename -> '${to}'`);
        }
      };

      expect(writeAuthoredModuleCacheFile(dir, "bundle.mjs", content)).toBe(target);
      expect(renameAttempts).toBe(1);
      expect(state.entries.get(target)).toEqual({ kind: "file", content });
      expect(tempFiles()).toEqual([]);
    },
  );

  it.each([
    ["missing target", undefined],
    ["directory target", { kind: "dir" } as VirtualEntry],
    ["truncated target", { kind: "file", content: "short" } as VirtualEntry],
    [
      "modified same-size target",
      { kind: "file", content: "export default 'diff-payload';\n" } as VirtualEntry,
    ],
    ["symlink target", { kind: "symlink", target: "/outside/target.mjs" } as VirtualEntry],
  ])(
    "cleans up the temp file and rethrows EPERM rename failure when target is a %s",
    (label, targetEntry) => {
      const dir = join("/", "cache", `rename-failure-${label.replaceAll(" ", "-")}`);
      const target = join(dir, "bundle.mjs");
      state.entries.set("/outside/target.mjs", {
        kind: "file",
        content: "export default 'full-payload';\n",
      });

      state.onRename = (_from, to) => {
        if (to === target) {
          if (targetEntry !== undefined) state.entries.set(target, targetEntry);
          throw errno("EPERM", `rename -> '${to}'`);
        }
      };

      expect(() =>
        writeAuthoredModuleCacheFile(dir, "bundle.mjs", "export default 'full-payload';\n"),
      ).toThrow(/EPERM/);
      expect(tempFiles()).toEqual([]);
    },
  );

  it("atomically replaces modified and symlinked pre-existing cache entries instead of reusing them", () => {
    const dir = join("/", "cache", "modified-and-symlinked");
    const modifiedPath = join(dir, "deadbeef.mjs");
    const symlinkPath = join(dir, "cafebabe.mjs");
    const outsidePath = join("/", "outside", "payload.mjs");
    const expected = "export default 'safe-code';\n";
    const sameLengthModified = "export default 'diff-code';\n";
    expect(Buffer.byteLength(sameLengthModified, "utf8")).toBe(Buffer.byteLength(expected, "utf8"));

    state.entries.set(dir, { kind: "dir" });
    state.entries.set(modifiedPath, { kind: "file", content: sameLengthModified });
    state.entries.set(outsidePath, { kind: "file", content: expected });
    state.entries.set(symlinkPath, { kind: "symlink", target: outsidePath });

    expect(writeAuthoredModuleCacheFile(dir, "deadbeef.mjs", expected)).toBe(modifiedPath);
    expect(state.entries.get(modifiedPath)).toEqual({ kind: "file", content: expected });

    expect(writeAuthoredModuleCacheFile(dir, "cafebabe.mjs", expected)).toBe(symlinkPath);
    expect(state.entries.get(symlinkPath)).toEqual({ kind: "file", content: expected });
    expect(state.entries.get(outsidePath)).toEqual({ kind: "file", content: expected });
    expect(tempFiles()).toEqual([]);
  });

  it("retries transient EPERM/EBUSY rename collisions and succeeds once the lock clears", () => {
    const dir = join("/", "cache", "transient-rename-collision");
    const target = join(dir, "bundle.mjs");
    const content = "export default 'retried';\n";
    let renameAttempts = 0;

    state.onRename = (_from, to) => {
      if (to === target) {
        renameAttempts += 1;
        if (renameAttempts === 1) throw errno("EPERM", `rename -> '${to}'`);
        if (renameAttempts === 2) throw errno("EBUSY", `rename -> '${to}'`);
      }
    };

    expect(writeAuthoredModuleCacheFile(dir, "bundle.mjs", content)).toBe(target);
    expect(renameAttempts).toBe(3);
    expect(state.entries.get(target)).toEqual({ kind: "file", content });
    expect(tempFiles()).toEqual([]);
  });
});
