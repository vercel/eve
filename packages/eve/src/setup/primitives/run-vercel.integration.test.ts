import { existsSync } from "node:fs";
import { chmod, chown, mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

import { afterEach, describe, expect, test, vi } from "vitest";

import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

import { captureVercel, resolveVercelInvocation } from "./run-vercel.js";

const createScratchDirectory = useTemporaryDirectories();

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function writeFakeVercel(
  dir: string,
  output: string,
  options: { readonly markerFile?: string; readonly mode?: number } = {},
): Promise<string> {
  await mkdir(dir, { recursive: true });
  if (process.platform === "win32") {
    const filePath = join(dir, "vercel.cmd");
    const lines = ["@echo off"];
    if (options.markerFile !== undefined) {
      lines.push(`echo invoked>"${options.markerFile}"`);
    }
    lines.push(`echo ${output}`);
    await writeFile(filePath, `${lines.join("\r\n")}\r\n`, "utf8");
    return filePath;
  }

  const filePath = join(dir, "vercel");
  const lines = ["#!/bin/sh"];
  if (options.markerFile !== undefined) {
    lines.push(`printf 'invoked' > '${options.markerFile.replaceAll("'", "'\\''")}'`);
  }
  lines.push(`printf '%s\\n' '${output.replaceAll("'", "'\\''")}'`);
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  await chmod(filePath, options.mode ?? 0o755);
  return filePath;
}

describe("run-vercel trusted binary resolution", () => {
  test("never selects or executes local cwd or ancestor node_modules/.bin/vercel binaries", async () => {
    const root = await createScratchDirectory("eve-vercel-local-");
    const appRoot = join(root, "nested", "agent");
    const cwdMarker = join(root, "cwd-local");
    const parentMarker = join(root, "parent-local");

    const localCwd = await writeFakeVercel(join(appRoot, "node_modules", ".bin"), "cwd-local", {
      markerFile: cwdMarker,
    });
    const localParent = await writeFakeVercel(join(root, "node_modules", ".bin"), "parent-local", {
      markerFile: parentMarker,
    });

    vi.stubEnv("PATH", "");
    vi.stubEnv("Path", "");

    const withoutPath = resolveVercelInvocation(appRoot, ["whoami"]);
    expect(withoutPath.executable).toBe("vercel");
    expect(withoutPath.executable).not.toBe(localCwd);
    expect(withoutPath.executable).not.toBe(localParent);

    const missingResult = await captureVercel(["whoami"], { cwd: appRoot, nonInteractive: true });
    expect(missingResult.ok).toBe(false);
    expect(existsSync(cwdMarker)).toBe(false);
    expect(existsSync(parentMarker)).toBe(false);

    const trustedDir = join(root, "trusted-bin");
    const trustedVercel = await writeFakeVercel(trustedDir, "trusted-cli");
    if (process.platform !== "win32") {
      await chmod(trustedDir, 0o755);
    }
    vi.stubEnv("PATH", trustedDir);
    if (process.platform === "win32") {
      vi.stubEnv("Path", trustedDir);
    }

    const withTrustedPath = resolveVercelInvocation(appRoot, ["whoami"]);
    expect(withTrustedPath.executable.toLowerCase()).toBe(trustedVercel.toLowerCase());

    const trustedResult = await captureVercel(["whoami"], { cwd: appRoot, nonInteractive: true });
    expect(trustedResult).toEqual({
      ok: true,
      stdout: process.platform === "win32" ? "trusted-cli\r\n" : "trusted-cli\n",
    });
    expect(existsSync(cwdMarker)).toBe(false);
    expect(existsSync(parentMarker)).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "allows current-user 0o775 dirs, skips world-writable/foreign/untrusted-symlink entries, and strips untrusted dirs from child PATH",
    async () => {
      const root = await createScratchDirectory("eve-vercel-path-trust-");
      const appRoot = join(root, "repo");
      const untrustedMarker = join(root, "untrusted-executed");

      await writeFakeVercel(appRoot, "relative-dot", { markerFile: untrustedMarker });
      const localBin = join(appRoot, "node_modules", ".bin");
      await writeFakeVercel(localBin, "local-bin", {
        markerFile: untrustedMarker,
      });

      const worldWritableDir = join(root, "world-writable-dir");
      await writeFakeVercel(worldWritableDir, "world-dir", { markerFile: untrustedMarker });
      await chmod(worldWritableDir, 0o777);

      const worldWritableExeDir = join(root, "world-writable-exe-dir");
      await writeFakeVercel(worldWritableExeDir, "world-exe", {
        markerFile: untrustedMarker,
        mode: 0o777,
      });
      await chmod(worldWritableExeDir, 0o755);

      const symlinkDir = join(root, "trusted-symlink-dir");
      await mkdir(symlinkDir, { recursive: true });
      await chmod(symlinkDir, 0o755);
      const untrustedTargetDir = join(root, "symlink-target-world-writable");
      const untrustedTargetExe = await writeFakeVercel(untrustedTargetDir, "symlink-local", {
        markerFile: untrustedMarker,
        mode: 0o755,
      });
      await chmod(untrustedTargetDir, 0o777);
      await symlink(untrustedTargetExe, join(symlinkDir, "vercel"));

      const untrustedPath = [
        "",
        ".",
        "./node_modules/.bin",
        localBin,
        worldWritableDir,
        worldWritableExeDir,
        symlinkDir,
      ].join(delimiter);

      vi.stubEnv("PATH", untrustedPath);

      expect(resolveVercelInvocation(appRoot, ["whoami"]).executable).toBe("vercel");
      const blockedResult = await captureVercel(["whoami"], { cwd: appRoot, nonInteractive: true });
      expect(blockedResult.ok).toBe(false);
      if (!blockedResult.ok) {
        expect(blockedResult.failure.errno).toBe("ENOENT");
      }
      expect(existsSync(untrustedMarker)).toBe(false);

      const userGroupWritableDir = join(root, "user-0775-bin");
      const userGroupWritableExe = await writeFakeVercel(userGroupWritableDir, "from-0775-dir", {
        mode: 0o775,
      });
      await chmod(userGroupWritableDir, 0o775);

      vi.stubEnv("PATH", `${untrustedPath}${delimiter}${userGroupWritableDir}`);

      expect(resolveVercelInvocation(appRoot, ["whoami"])).toEqual({
        command: userGroupWritableExe,
        commandArgs: ["whoami"],
        executable: userGroupWritableExe,
      });

      const allowed0775 = await captureVercel(["whoami"], { cwd: appRoot, nonInteractive: true });
      expect(allowed0775).toEqual({ ok: true, stdout: "from-0775-dir\n" });

      if (typeof process.getgid === "function") {
        let entryGid = (await stat(userGroupWritableDir)).gid;
        if (
          (entryGid === 0 || (process.platform === "darwin" && entryGid === 80)) &&
          typeof process.getuid === "function" &&
          process.getuid() === 0
        ) {
          try {
            await chown(userGroupWritableDir, 0, 1);
            await chown(userGroupWritableExe, 0, 1);
            entryGid = (await stat(userGroupWritableDir)).gid;
          } catch {}
        }
        if (entryGid !== 0 && !(process.platform === "darwin" && entryGid === 80)) {
          const gidSpy = vi.spyOn(process, "getgid").mockReturnValue(entryGid + 1);
          expect(resolveVercelInvocation(appRoot, ["whoami"]).executable).toBe("vercel");
          gidSpy.mockRestore();
        }
      }
      if (typeof process.getuid === "function") {
        const uidSpy = vi.spyOn(process, "getuid").mockReturnValue(process.getuid() + 1);
        expect(resolveVercelInvocation(appRoot, ["whoami"]).executable).toBe("vercel");
        uidSpy.mockRestore();
      }

      const pathEchoDir = join(root, "path-echo-bin");
      await mkdir(pathEchoDir, { recursive: true });
      await chmod(pathEchoDir, 0o755);
      const pathEchoExe = join(pathEchoDir, "vercel");
      await writeFile(pathEchoExe, "#!/bin/sh\nprintf '%s\\n' \"$PATH\"\n", "utf8");
      await chmod(pathEchoExe, 0o755);

      const pathResult = await captureVercel(["whoami"], {
        cwd: appRoot,
        nonInteractive: true,
        extraEnv: {
          PATH: [worldWritableDir, localBin, pathEchoDir].join(delimiter),
        },
      });
      expect(pathResult).toEqual({ ok: true, stdout: `${pathEchoDir}\n` });
      expect(existsSync(untrustedMarker)).toBe(false);
    },
  );
});
