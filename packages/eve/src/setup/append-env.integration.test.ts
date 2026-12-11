import { chmod, lstat, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { appendEnv } from "./append-env.js";

describe("appendEnv", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    roots.length = 0;
  });

  async function makeRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "eve-append-env-"));
    roots.push(root);
    return root;
  }

  it("preserves CRLF line endings, export prefixes, and file permissions atomically", async () => {
    const root = await makeRoot();
    const envPath = join(root, ".env.local");
    await writeFile(envPath, "export EXISTING=1\r\n", "utf8");
    if (process.platform !== "win32") {
      await chmod(envPath, 0o600);
    }

    const result = await appendEnv(envPath, { EXISTING: "2", ADDED: "hello" });

    expect(result).toEqual({ written: ["ADDED"], skipped: ["EXISTING"] });
    expect(await readFile(envPath, "utf8")).toBe("export EXISTING=1\r\nADDED=hello\r\n");
    if (process.platform !== "win32") {
      expect((await stat(envPath)).mode & 0o777).toBe(0o600);
    }
  });

  it("writes through symlinks without replacing the symlink inode", async () => {
    const root = await makeRoot();
    const targetPath = join(root, "shared.env");
    const linkPath = join(root, ".env.local");
    await writeFile(targetPath, "BASE=1\n", "utf8");
    await symlink(targetPath, linkPath);

    const result = await appendEnv(linkPath, { TOKEN: "secret" });

    expect(result).toEqual({ written: ["TOKEN"], skipped: [] });
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect(await readFile(targetPath, "utf8")).toBe("BASE=1\nTOKEN=secret\n");
  });

  it("creates new env files with owner-only permissions on POSIX", async () => {
    const root = await makeRoot();
    const envPath = join(root, ".env.local");

    const result = await appendEnv(envPath, { SECRET_TOKEN: "top-secret" });

    expect(result).toEqual({ written: ["SECRET_TOKEN"], skipped: [] });
    expect(await readFile(envPath, "utf8")).toBe("SECRET_TOKEN=top-secret\n");
    if (process.platform !== "win32") {
      expect((await stat(envPath)).mode & 0o777).toBe(0o600);
    }
  });
});
