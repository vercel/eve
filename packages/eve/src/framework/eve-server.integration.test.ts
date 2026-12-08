import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DevelopmentServerState } from "#internal/nitro/host/dev-server-state.js";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

import { resolveEveChildCommand, resolveSharedEveDevServer } from "./eve-server.js";

const tempRoots: string[] = [];

afterEach(async () => {
  spawnMock.mockReset();
  vi.unstubAllGlobals();
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function createRegisteredApp(input: { recordId: string }): Promise<string> {
  const appRoot = await mkdtemp(join(tmpdir(), "eve-framework-dev-server-"));
  tempRoots.push(appRoot);
  await mkdir(join(appRoot, ".eve"), { recursive: true });
  await writeFile(
    join(appRoot, ".eve", "nuxt-dev-server.json"),
    JSON.stringify({
      appRoot,
      origin: "http://127.0.0.1:49152",
      pid: null,
      updatedAt: new Date().toISOString(),
    }),
  );
  await new DevelopmentServerState({ appRoot }).write({
    url: "http://127.0.0.1:49152/",
    pid: process.pid,
    id: input.recordId,
  });
  return appRoot;
}

describe("resolveSharedEveDevServer", () => {
  it("reuses a registered server whose id matches the app's own record instead of spawning", async () => {
    const appRoot = await createRegisteredApp({ recordId: "server-a" });
    const fetchMock = vi.fn(async () => Response.json({ revision: "rev-1", serverId: "server-a" }));
    vi.stubGlobal("fetch", fetchMock);

    const handle = await resolveSharedEveDevServer({
      appRoot,
      host: { label: "Nuxt", slug: "nuxt" },
    });

    expect(handle).toEqual({ origin: "http://127.0.0.1:49152" });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      new URL("/eve/v1/dev/runtime-artifacts", "http://127.0.0.1:49152"),
      { redirect: "error", signal: expect.any(AbortSignal) },
    );
  });

  it("does not reuse a registered origin that another app's eve server now holds", async () => {
    const appRoot = await createRegisteredApp({ recordId: "server-a" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ revision: "rev-1", serverId: "server-of-another-app" })),
    );

    await expect(
      resolveSharedEveDevServer({ appRoot, host: { label: "Nuxt", slug: "nuxt" } }),
    ).rejects.toThrow();

    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});

describe("resolveEveChildCommand", () => {
  async function createPath(): Promise<{ bun: string; nodeDir: string; shimDir: string }> {
    const root = await mkdtemp(join(tmpdir(), "eve-child-command-"));
    tempRoots.push(root);
    const bun = join(root, "bun");
    const shimDir = join(root, "bun-node");
    const nodeDir = join(root, "node-bin");
    await writeFile(bun, "#!/bin/sh\n");
    await chmod(bun, 0o755);
    await mkdir(shimDir);
    await symlink(bun, join(shimDir, "node"));
    await mkdir(nodeDir);
    await writeFile(join(nodeDir, "node"), "#!/bin/sh\n");
    await chmod(join(nodeDir, "node"), 0o755);
    return { bun, nodeDir, shimDir };
  }

  it("uses its own executable when it runs on Node.js", async () => {
    await expect(
      resolveEveChildCommand({ execPath: "/usr/bin/node", path: "", platform: "linux" }),
    ).resolves.toBe("/usr/bin/node");
  });

  it.skipIf(process.platform === "win32")(
    "skips Bun's node shim and picks Node.js from PATH under Bun",
    async () => {
      const { bun, nodeDir, shimDir } = await createPath();

      await expect(
        resolveEveChildCommand({
          bunVersion: "1.4.5",
          execPath: bun,
          path: [shimDir, nodeDir].join(delimiter),
          platform: "linux",
        }),
      ).resolves.toBe(join(nodeDir, "node"));
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a version manager's node shim as the PATH entry so it dispatches by name",
    async () => {
      const { bun, shimDir } = await createPath();
      const managerDir = join(dirname(shimDir), "manager");
      await mkdir(join(managerDir, "shims"), { recursive: true });
      await writeFile(join(managerDir, "mise"), "#!/bin/sh\n");
      await chmod(join(managerDir, "mise"), 0o755);
      await symlink(join(managerDir, "mise"), join(managerDir, "shims", "node"));

      await expect(
        resolveEveChildCommand({
          bunVersion: "1.4.5",
          execPath: bun,
          path: [shimDir, join(managerDir, "shims")].join(delimiter),
          platform: "linux",
        }),
      ).resolves.toBe(join(managerDir, "shims", "node"));
    },
  );

  it.skipIf(process.platform === "win32")(
    "names Node.js when only Bun's node shim is on PATH",
    async () => {
      const { bun, shimDir } = await createPath();

      await expect(
        resolveEveChildCommand({
          bunVersion: "1.4.5",
          execPath: bun,
          path: shimDir,
          platform: "linux",
        }),
      ).rejects.toThrow(
        "eve needs Node.js to run its dev server, but this process runs on Bun 1.4.5 and no Node.js `node` is on PATH. Install Node.js, or run the app without `--bun`.",
      );
    },
  );
});
