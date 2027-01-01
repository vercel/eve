import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createDevDiagnosticDump,
  findOnPath,
  measureSessionsDirectory,
  type DevEnvironmentInfo,
} from "./diagnostic-dump.js";

const ENVIRONMENT: DevEnvironmentInfo = {
  eveVersion: "0.9.9",
  nodeVersion: "v26.0.0",
  platform: "darwin arm64",
  vercelCliVersion: "48.1.0",
  vercelCliPath: "/usr/local/bin/vercel",
  sessionsDirectory: { path: ".eve/.workflow-data", bytes: 2048 },
};

describe("createDevDiagnosticDump", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      roots.map((root) =>
        rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
      ),
    );
    roots.length = 0;
  });

  async function makeRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "eve-dump-"));
    roots.push(root);
    await mkdir(join(root, ".eve", "logs"), { recursive: true });
    return root;
  }

  it("derives the dump path from the log instance and writes environment + stats", async () => {
    const root = await makeRoot();
    const logPath = join(root, ".eve", "logs", "dev-2026-07-17T12-00-00.000Z-123.log");
    let nowMs = new Date("2026-07-17T12:00:00.000Z").getTime();

    const dump = createDevDiagnosticDump(root, logPath, {
      environment: () => Promise.resolve(ENVIRONMENT),
      now: () => new Date(nowMs),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    nowMs += 95_000;
    dump.updateSessionStats({
      prompts: 2,
      inputTokens: 140,
      outputTokens: 25,
      toolCalls: { bash: 2, weather: 1 },
      subagents: 1,
    });
    await dump.close();

    expect(dump.path).toBe(join(root, ".eve", "logs", "dev-2026-07-17T12-00-00.000Z-123.dump"));
    expect(dump.displayPath).toBe(".eve/logs/dev-2026-07-17T12-00-00.000Z-123.dump");
    if (process.platform !== "win32") {
      expect((await stat(dump.path)).mode & 0o777).toBe(0o600);
    }

    const content = await readFile(dump.path, "utf8");
    expect(JSON.parse(content)).toEqual({
      updatedAt: "2026-07-17T12:01:35.000Z",
      durationMs: 95_000,
      environment: ENVIRONMENT,
      session: {
        prompts: 2,
        inputTokens: 140,
        outputTokens: 25,
        toolCalls: { bash: 2, weather: 1 },
        subagents: 1,
      },
    });
  });

  it("keeps a pending marker when environment collection fails", async () => {
    const root = await makeRoot();
    const logPath = join(root, ".eve", "logs", "dev-2026-07-17T12-00-00.000Z-9.log");

    const dump = createDevDiagnosticDump(root, logPath, {
      environment: () => Promise.reject(new Error("no network")),
      now: () => new Date("2026-07-17T12:00:00.000Z"),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await dump.close();

    expect(JSON.parse(await readFile(dump.path, "utf8"))).toMatchObject({
      environment: null,
      session: null,
    });
  });
});

describe("measureSessionsDirectory", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    roots.length = 0;
  });

  it("measures the local sessions directory when present", async () => {
    const root = await mkdtemp(join(tmpdir(), "eve-dump-env-"));
    roots.push(root);
    const dataDir = join(root, ".eve", ".workflow-data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "world.db"), "0123456789");
    await writeFile(join(dataDir, "world.db-wal"), "01234");

    expect(await measureSessionsDirectory(root)).toEqual({
      path: ".eve/.workflow-data",
      bytes: 15,
    });
  });

  it("returns undefined when the store does not exist yet", async () => {
    const root = await mkdtemp(join(tmpdir(), "eve-dump-env-"));
    roots.push(root);

    expect(await measureSessionsDirectory(root)).toBeUndefined();
  });
});

describe("findOnPath filesystem trust", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    roots.length = 0;
  });

  it.skipIf(process.platform === "win32")(
    "allows current-user 0o775 directories and skips world-writable dirs and symlinks into untrusted dirs",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "eve-dump-path-"));
      roots.push(root);

      const worldDir = join(root, "world");
      await mkdir(worldDir, { recursive: true });
      const worldBin = join(worldDir, "vercel");
      await writeFile(worldBin, "#!/bin/sh\necho blocked\n", "utf8");
      await chmod(worldBin, 0o755);
      await chmod(worldDir, 0o777);

      const symlinkDir = join(root, "symlink-dir");
      await mkdir(symlinkDir, { recursive: true });
      await chmod(symlinkDir, 0o755);
      await symlink(worldBin, join(symlinkDir, "vercel"));

      const userGroupWritableDir = join(root, "user-0775");
      await mkdir(userGroupWritableDir, { recursive: true });
      const trustedBin = join(userGroupWritableDir, "vercel");
      await writeFile(trustedBin, "#!/bin/sh\necho ok\n", "utf8");
      await chmod(trustedBin, 0o775);
      await chmod(userGroupWritableDir, 0o775);

      expect(
        await findOnPath("vercel", {
          env: { PATH: [worldDir, symlinkDir].join(delimiter) },
        }),
      ).toBeUndefined();

      expect(
        await findOnPath("vercel", {
          env: { PATH: [worldDir, symlinkDir, userGroupWritableDir].join(delimiter) },
        }),
      ).toBe(trustedBin);
    },
  );
});
