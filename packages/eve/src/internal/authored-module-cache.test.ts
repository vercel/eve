import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { writeAuthoredModuleCacheFile } from "#internal/authored-module-cache.js";

type VirtualEntry = { readonly kind: "dir" } | { readonly kind: "file"; readonly content: string };

const state = vi.hoisted(() => ({
  entries: new Map<string, VirtualEntry>(),
  onRename: undefined as ((from: string, to: string) => void) | undefined,
  onWrite: undefined as ((path: string, data: string) => void) | undefined,
}));

function errno(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

vi.mock("node:fs", () => ({
  mkdirSync: (path: string) => {
    let current = path;
    while (true) {
      if (!state.entries.has(current)) state.entries.set(current, { kind: "dir" });
      const next = dirname(current);
      if (next === current) break;
      current = next;
    }
  },
  renameSync: (from: string, to: string) => {
    state.onRename?.(from, to);
    const source = state.entries.get(from);
    if (source === undefined) throw errno("ENOENT", `rename '${from}' -> '${to}'`);
    state.entries.set(to, source);
    state.entries.delete(from);
  },
  statSync: (path: string) => {
    const entry = state.entries.get(path);
    if (entry === undefined) throw errno("ENOENT", `stat '${path}'`);
    return {
      isFile: () => entry.kind === "file",
      mtimeMs: Date.now(),
      size: entry.kind === "file" ? Buffer.byteLength(entry.content) : 0,
    };
  },
  unlinkSync: (path: string) => {
    if (!state.entries.delete(path)) throw errno("ENOENT", `unlink '${path}'`);
  },
  utimesSync: (path: string) => {
    if (!state.entries.has(path)) throw errno("ENOENT", `utimes '${path}'`);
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
  ])(
    "cleans up the temp file and rethrows EPERM rename failure when target is a %s",
    (label, targetEntry) => {
      const dir = join("/", "cache", `rename-failure-${label.replaceAll(" ", "-")}`);
      const target = join(dir, "bundle.mjs");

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
