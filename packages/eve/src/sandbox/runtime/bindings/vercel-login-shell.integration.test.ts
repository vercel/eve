import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defineSandboxProvider } from "#public/sandbox/provider.js";
import type { VercelSandboxSession } from "#public/sandbox/vercel.js";
import type { VercelSandboxRuntimeOptions } from "#sandbox/contracts/vercel-sandbox.js";
import {
  createVercelSandbox,
  type VercelSandboxPreparedArtifact,
  type VercelSandboxSessionState,
} from "#sandbox/runtime/bindings/vercel.js";
import { createSandboxEnvironmentHarness } from "#testing/sandbox/sandbox-provider-harness.js";

vi.mock("#runtime/sandbox/prepared-artifacts.js", () => ({
  loadSandboxPreparedArtifact: vi.fn(async () => ({ snapshotId: "prepared-snapshot" })),
}));

vi.mock("#compiled/@vercel/oidc/index.js", () => ({
  getVercelOidcToken: vi.fn(async () => {
    throw new Error("No ambient Vercel OIDC token in tests.");
  }),
}));

vi.mock("#compiled/@vercel/sandbox/index.js", () => ({ Sandbox: {}, Snapshot: {} }));

/**
 * A fake Vercel sandbox whose `runCommand` executes the binding's real `bash`
 * argv on the host, with `HOME` pointed at a directory the test controls.
 */
function createHostBashSandbox(name: string, home: string) {
  const session = {
    createdAt: new Date(),
    startedAt: new Date(),
    status: "running",
    timeout: 30 * 60_000,
    extendTimeout: vi.fn(async (duration: number) => {
      session.timeout += duration;
    }),
  };
  let tags: Record<string, string> | undefined;
  const sandbox = {
    currentSnapshotId: "",
    currentSession: () => session,
    delete: vi.fn(async () => undefined),
    fs: { rm: vi.fn(async () => undefined), unlink: vi.fn(async () => undefined) },
    name,
    readFile: vi.fn(async () => null),
    runCommand: vi.fn(async (command: { readonly args?: string[]; readonly cmd: string }) => {
      if (command.cmd !== "bash") {
        return {
          exitCode: 0,
          stderr: async (): Promise<string> => "",
          stdout: async (): Promise<string> => "",
        };
      }
      const result = spawnSync(command.cmd, command.args ?? [], {
        encoding: "utf8",
        env: { ...process.env, HOME: home },
      });
      return {
        exitCode: result.status,
        stderr: async (): Promise<string> => result.stderr,
        stdout: async (): Promise<string> => result.stdout,
      };
    }),
    snapshot: vi.fn(async () => {
      sandbox.currentSnapshotId = `${name}-snapshot`;
      return { snapshotId: sandbox.currentSnapshotId };
    }),
    sourceSnapshotId: undefined as string | undefined,
    status: "running",
    stop: vi.fn(async () => undefined),
    get tags() {
      return tags;
    },
    timeout: 30 * 60_000,
    update: vi.fn(async (params: { tags?: Record<string, string> }) => {
      if (params.tags !== undefined) tags = params.tags;
    }),
    updateNetworkPolicy: vi.fn(async () => undefined),
    writeFiles: vi.fn(async () => undefined),
  };
  return sandbox;
}

async function openHostBashSession(home: string) {
  const sandboxModule = {
    Sandbox: {
      create: vi.fn(async (options: { name: string }) => createHostBashSandbox(options.name, home)),
      get: vi.fn(async () => null),
    },
    Snapshot: { get: vi.fn(async () => ({ status: "created" })) },
  };
  const provider = defineSandboxProvider({
    name: "vercel",
    environment: () =>
      createVercelSandbox({
        createSandbox: async ({ createOptions, sandboxModule: module }) =>
          await module.Sandbox.create(createOptions),
        loadSandboxModule: async () => sandboxModule as never,
      }),
  });
  const harness = createSandboxEnvironmentHarness<
    VercelSandboxRuntimeOptions,
    VercelSandboxPreparedArtifact,
    VercelSandboxSessionState,
    VercelSandboxSession
  >(provider.environment({ prepare: async () => {} }), {});
  await harness.prepare({ appRoot: "/tmp/test-app-root" });
  return await harness.openSession({ appRoot: "/tmp/test-app-root", sandboxName: "session-key" });
}

describe("Vercel sandbox login shell", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "eve-bash-logout-"));
    // Ubuntu's default ~/.bash_logout runs `clear_console`, which fails without a TTY.
    writeFileSync(join(home, ".bash_logout"), "false\n");
  });

  afterEach(() => {
    rmSync(home, { force: true, recursive: true });
  });

  // Regression for #7892: a failing ~/.bash_logout replaced the command's exit code.
  it.fails("returns the command's own exit code when ~/.bash_logout fails", async () => {
    const handle = await openHostBashSession(home);

    await expect(handle.sandbox.run({ command: "set -e; exit 3" })).resolves.toMatchObject({
      exitCode: 3,
    });
    await expect(handle.sandbox.run({ command: "set -e; exit 0" })).resolves.toMatchObject({
      exitCode: 0,
    });
  });
});
