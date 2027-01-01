import { describe, expect, it, vi } from "vitest";

import { createBashSandbox } from "#sandbox/runtime/bindings/just-bash-runtime.js";

vi.mock("node:fs/promises", () => ({
  mkdir: vi.fn(async () => undefined),
  readFile: vi.fn(async () => "{}"),
  writeFile: vi.fn(async () => undefined),
}));

vi.mock("#sandbox/runtime/bindings/local-provider-utils.js", () => ({
  pathExists: vi.fn(async () => false),
}));

describe("createBashSandbox", () => {
  it("caps ReadWriteFs maxFileReadSize and enables denyPrivateRanges on network", async () => {
    const readWriteFsOptions: Array<{
      readonly allowSymlinks?: boolean;
      readonly maxFileReadSize?: number;
      readonly root?: string;
    }> = [];
    const sandboxCreateOptions: Array<Record<string, unknown>> = [];

    class FakeReadWriteFs {
      constructor(options: {
        readonly allowSymlinks?: boolean;
        readonly maxFileReadSize?: number;
        readonly root?: string;
      }) {
        readWriteFsOptions.push(options);
      }

      async mkdir() {}
      async readFileBuffer() {
        return new Uint8Array();
      }
      async exists() {
        return false;
      }
      async rm() {}
      async writeFile() {}
    }

    const fakeJustBash = {
      DefenseInDepthBox: {
        runTrustedAsync: async <T>(fn: () => Promise<T>) => await fn(),
      },
      ReadWriteFs: FakeReadWriteFs,
      Sandbox: {
        create: vi.fn(async (options: Record<string, unknown>) => {
          sandboxCreateOptions.push(options);
          return {
            bashEnvInstance: { getEnv: () => ({}) },
            runCommand: vi.fn(),
            stop: vi.fn(async () => undefined),
          };
        }),
      },
      defineCommand: vi.fn((name: string, execute: unknown) => ({ execute, name })),
    };

    await createBashSandbox({
      justBash: fakeJustBash as never,
      resolveProjectPath: (path) => path,
      rootPath: "/tmp/sandbox-root",
      storagePath: "/tmp/storage",
    });

    expect(readWriteFsOptions).toHaveLength(1);
    expect(readWriteFsOptions[0]?.maxFileReadSize).toBe(64 * 1024 * 1024);
    expect(readWriteFsOptions[0]?.maxFileReadSize).toBeLessThan(Number.MAX_SAFE_INTEGER);
    expect(sandboxCreateOptions).toHaveLength(1);
    expect(sandboxCreateOptions[0]?.network).toEqual({
      dangerouslyAllowFullInternetAccess: true,
      denyPrivateRanges: true,
    });
  });
});
