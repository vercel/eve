import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  assertNoHostLocalText,
  assertPortableMetadata,
  canonicalHostRoots,
} from "#internal/portable-bundle/portable-bundle-guard.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const createTemporaryDirectory = useTemporaryDirectories();
const temporaryDirectory = async (): Promise<string> =>
  realpath(await createTemporaryDirectory("eve-portable-guard-"));

describe("canonicalHostRoots", () => {
  it("includes the real path of a symlinked root, so output that names either form is caught", async () => {
    const real = await temporaryDirectory();
    const linkParent = await temporaryDirectory();
    const link = join(linkParent, "app");
    await symlink(real, link);
    const roots = await canonicalHostRoots([link]);
    const posix = (path: string): string => path.replaceAll("\\", "/");
    expect(roots).toEqual(expect.arrayContaining([posix(link), posix(real)]));
    expect(() => assertNoHostLocalText(`${posix(real)}/agent`, roots, "f")).toThrow(/leak/u);
  });
});

describe("assertPortableMetadata", () => {
  it("rejects a workspace-resources symlink that points at an absolute path and accepts a relative one", async () => {
    const compileDirectory = await temporaryDirectory();
    const resources = join(compileDirectory, "workspace-resources", "__root__");
    await mkdir(resources, { recursive: true });
    await writeFile(join(resources, "real.txt"), "x");
    await symlink("real.txt", join(resources, "relative-link"));
    await expect(assertPortableMetadata(compileDirectory, ["/elsewhere"])).resolves.toBeUndefined();

    await symlink("/etc/hosts", join(resources, "absolute-link"));
    await expect(assertPortableMetadata(compileDirectory, ["/elsewhere"])).rejects.toThrow(
      /absolute target/u,
    );
  });

  it("rejects host-local text in the compile metadata", async () => {
    const compileDirectory = await temporaryDirectory();
    await writeFile(join(compileDirectory, "compile-metadata.json"), '{"appRoot":"/work/app"}');
    await expect(assertPortableMetadata(compileDirectory, ["/work/app"])).rejects.toThrow(/leak/u);
  });
});
