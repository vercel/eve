import { resolve } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  realpath: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  readFile: fsMocks.readFile,
  realpath: fsMocks.realpath,
}));

import { createSandboxProviderFiles } from "#sandbox/runtime/provider-files.js";

const SANDBOX_ROOT = resolve("/app/agent/sandbox");

describe("createSandboxProviderFiles", () => {
  beforeEach(() => {
    fsMocks.readFile.mockReset();
    fsMocks.realpath.mockReset();
  });

  it.each(["../secret.txt", "nested/../../secret.txt", "..", "/etc/passwd"])(
    "rejects paths that escape the authored sandbox root (%s)",
    async (escapePath) => {
      const files = createSandboxProviderFiles(SANDBOX_ROOT);
      await expect(files.read(escapePath)).rejects.toThrow(
        /Sandbox provider file path escapes the authored sandbox root/u,
      );
      await expect(files.readText(escapePath)).rejects.toThrow(
        /Sandbox provider file path escapes the authored sandbox root/u,
      );
      expect(fsMocks.realpath).not.toHaveBeenCalled();
      expect(fsMocks.readFile).not.toHaveBeenCalled();
    },
  );

  it("rejects symlinks whose canonical target resolves outside the authored sandbox root", async () => {
    const outsideTarget = resolve("/outside/secret.txt");
    fsMocks.realpath.mockImplementation(async (target: string) =>
      target === SANDBOX_ROOT ? SANDBOX_ROOT : outsideTarget,
    );

    const files = createSandboxProviderFiles(SANDBOX_ROOT);
    await expect(files.read("escape-link.txt")).rejects.toThrow(
      /Sandbox provider file resolves outside the authored sandbox root/u,
    );
    expect(fsMocks.readFile).not.toHaveBeenCalled();
  });

  it("reads files that remain inside the canonical sandbox root", async () => {
    const insideTarget = resolve(SANDBOX_ROOT, "config.json");
    fsMocks.realpath.mockImplementation(async (target: string) => target);
    fsMocks.readFile.mockResolvedValue(Buffer.from('{"ok":true}'));

    const files = createSandboxProviderFiles(SANDBOX_ROOT);
    await expect(files.readText("config.json")).resolves.toBe('{"ok":true}');
    expect(fsMocks.readFile).toHaveBeenCalledWith(insideTarget);
  });
});
