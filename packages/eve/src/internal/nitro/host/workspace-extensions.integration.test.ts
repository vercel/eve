import { mkdir, mkdtemp, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  EXTENSION_COMPATIBILITY_MANIFEST_FILENAME,
  EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
  EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
  EXTENSION_COMPATIBILITY_MANIFEST_KIND,
  writeExtensionCompatibilityManifest,
} from "#compiler/extension-compatibility.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { resolveExtensionBuildLockPath } from "#internal/nitro/host/extension-build-lock.js";

const mocks = vi.hoisted(() => ({
  buildExtensionPackage: vi.fn(async () => undefined),
}));

vi.mock("#internal/nitro/host/build-extension.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#internal/nitro/host/build-extension.js")>()),
  buildExtensionPackage: mocks.buildExtensionPackage,
}));

import { buildWorkspaceExtensions } from "#internal/nitro/host/workspace-extensions.js";

const temporaryDirectories: string[] = [];

beforeEach(() => {
  mocks.buildExtensionPackage.mockClear();
});

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(async (path) => await rm(path, { force: true, recursive: true })),
  );
});

describe("buildWorkspaceExtensions", () => {
  it("builds a mounted workspace extension whose distribution is missing", async () => {
    const appRoot = await createWorkspaceAgent(["alpha"]);

    await buildWorkspaceExtensions(appRoot);

    expect(mocks.buildExtensionPackage).toHaveBeenCalledOnce();
    expect(mocks.buildExtensionPackage).toHaveBeenCalledWith(
      join(appRoot, "packages", "alpha"),
      expect.objectContaining({ packageName: "@acme/alpha" }),
    );
  });

  it("skips an extension whose distribution is newer than its build inputs", async () => {
    const appRoot = await createWorkspaceAgent(["alpha"]);
    await writeDistributionManifest(join(appRoot, "packages", "alpha"), { builtAt: FUTURE });

    await buildWorkspaceExtensions(appRoot);

    expect(mocks.buildExtensionPackage).not.toHaveBeenCalled();
  });

  it("rebuilds an extension edited after its distribution was built", async () => {
    const appRoot = await createWorkspaceAgent(["alpha"]);
    const packageRoot = join(appRoot, "packages", "alpha");
    await writeDistributionManifest(packageRoot, { builtAt: PAST });

    await buildWorkspaceExtensions(appRoot);

    expect(mocks.buildExtensionPackage).toHaveBeenCalledOnce();
  });

  it("rebuilds an extension distribution built by another eve version", async () => {
    const appRoot = await createWorkspaceAgent(["alpha"]);
    await writeDistributionManifest(join(appRoot, "packages", "alpha"), {
      builtAt: FUTURE,
      builtWithEve: "0.0.0-other",
    });

    await buildWorkspaceExtensions(appRoot);

    expect(mocks.buildExtensionPackage).toHaveBeenCalledOnce();
  });

  it("builds a shared stale extension once when agent builds run concurrently", async () => {
    const appRoot = await createWorkspaceAgent(["alpha"]);
    const packageRoot = join(appRoot, "packages", "alpha");
    mocks.buildExtensionPackage.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await writeDistributionManifest(packageRoot, { builtAt: FUTURE });
    });

    await Promise.all([buildWorkspaceExtensions(appRoot), buildWorkspaceExtensions(appRoot)]);

    expect(mocks.buildExtensionPackage).toHaveBeenCalledOnce();
    await expect(stat(resolveExtensionBuildLockPath(packageRoot))).rejects.toThrow();
  });

  it("takes over an extension build lock abandoned by a crashed build", async () => {
    const appRoot = await createWorkspaceAgent(["alpha"]);
    const lockPath = resolveExtensionBuildLockPath(join(appRoot, "packages", "alpha"));
    await mkdir(lockPath, { recursive: true });
    await utimes(lockPath, PAST, PAST);

    await buildWorkspaceExtensions(appRoot);

    expect(mocks.buildExtensionPackage).toHaveBeenCalledOnce();
    await expect(stat(lockPath)).rejects.toThrow();
  });

  it("names the workspace extension and the command to run when its build fails", async () => {
    const appRoot = await createWorkspaceAgent(["alpha"]);
    mocks.buildExtensionPackage.mockRejectedValueOnce(new Error("tools/search.ts is invalid"));

    await expect(buildWorkspaceExtensions(appRoot)).rejects.toThrow(
      `Failed to build workspace extension "@acme/alpha" at ${join(appRoot, "packages", "alpha")}. Fix the error below, then rebuild the agent, or run \`eve extension build\` in that package directory to build it on its own.\ntools/search.ts is invalid`,
    );
  });

  it("builds extensions that declare each other as dependencies", async () => {
    const appRoot = await createWorkspaceAgent(["alpha", "beta"]);
    for (const [name, dependency] of [
      ["alpha", "beta"],
      ["beta", "alpha"],
    ] as const) {
      await writeText(
        join(appRoot, "packages", name, "package.json"),
        `${JSON.stringify({
          name: `@acme/${name}`,
          type: "module",
          eve: { extension: { source: "extension", dist: "dist/extension" } },
          dependencies: { [`@acme/${dependency}`]: "workspace:*" },
        })}\n`,
      );
    }

    await buildWorkspaceExtensions(appRoot);

    expect(mocks.buildExtensionPackage).toHaveBeenCalledTimes(2);
  });
});

const PAST = new Date("2000-01-01T00:00:00Z");
const FUTURE = new Date(Date.now() + 60 * 60 * 1000);

async function writeDistributionManifest(
  packageRoot: string,
  input: { readonly builtAt: Date; readonly builtWithEve?: string },
): Promise<void> {
  const distRoot = join(packageRoot, "dist", "extension");
  await mkdir(distRoot, { recursive: true });
  await writeExtensionCompatibilityManifest(distRoot, {
    kind: EXTENSION_COMPATIBILITY_MANIFEST_KIND,
    formatVersion: EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
    builtWithEve: input.builtWithEve ?? resolveInstalledPackageInfo().version,
    contractMajor: EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
  });
  const manifestPath = join(distRoot, EXTENSION_COMPATIBILITY_MANIFEST_FILENAME);
  await utimes(manifestPath, input.builtAt, input.builtAt);
}

async function createWorkspaceAgent(extensionNames: readonly string[]): Promise<string> {
  const appRoot = await mkdtemp(join(tmpdir(), "eve-workspace-extension-dev-"));
  temporaryDirectories.push(appRoot);
  await writeText(join(appRoot, "package.json"), '{"name":"workspace-agent","type":"module"}\n');
  await writeText(join(appRoot, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  await writeText(join(appRoot, "agent", "instructions.md"), "Test agent.\n");

  for (const name of extensionNames) {
    const packageRoot = join(appRoot, "packages", name);
    await writeText(
      join(appRoot, "agent", "extensions", `${name}.ts`),
      `export { default } from "../../packages/${name}";\n`,
    );
    await writeText(
      join(packageRoot, "package.json"),
      `${JSON.stringify({
        name: `@acme/${name}`,
        type: "module",
        eve: { extension: { source: "extension", dist: "dist/extension" } },
      })}\n`,
    );
    await writeText(join(packageRoot, "extension", "extension.ts"), "export default {};\n");
  }

  return await realpath(appRoot);
}

async function writeText(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, "utf8");
}
