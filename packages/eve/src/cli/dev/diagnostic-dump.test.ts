import { describe, expect, it } from "vitest";

import { findOnPath } from "./diagnostic-dump.js";

describe("findOnPath", () => {
  it("resolves PATHEXT extensions on Windows and skips extensionless shims", async () => {
    const present = new Set([
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\vercel",
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\vercel.CMD",
    ]);
    const resolved = await findOnPath("vercel", {
      platform: "win32",
      env: {
        Path: "C:\\Tools;C:\\Users\\dev\\AppData\\Roaming\\npm",
        PATHEXT: ".EXE;.CMD;.BAT",
      },
      isExecutableFile: async (candidate) => present.has(candidate),
    });

    expect(resolved).toBe("C:\\Users\\dev\\AppData\\Roaming\\npm\\vercel.CMD");
  });

  it("falls back to default Windows PATHEXT when PATHEXT is unset", async () => {
    const present = new Set(["C:\\bin\\vercel.CMD"]);
    const resolved = await findOnPath("vercel", {
      platform: "win32",
      env: { PATH: "C:\\bin" },
      isExecutableFile: async (candidate) => present.has(candidate),
    });

    expect(resolved).toBe("C:\\bin\\vercel.CMD");
  });

  it("does not double-append extensions when the Windows executable already has one", async () => {
    const checked: string[] = [];
    const resolved = await findOnPath("vercel.cmd", {
      platform: "win32",
      env: { PATH: "C:\\bin", PATHEXT: ".EXE;.CMD" },
      isExecutableFile: async (candidate) => {
        checked.push(candidate);
        return candidate === "C:\\bin\\vercel.cmd";
      },
    });

    expect(resolved).toBe("C:\\bin\\vercel.cmd");
    expect(checked).toEqual(["C:\\bin\\vercel.cmd"]);
  });

  it("resolves bare executables on POSIX", async () => {
    const present = new Set(["/usr/local/bin/vercel"]);
    const resolved = await findOnPath("vercel", {
      platform: "linux",
      env: { PATH: "/opt/bin:/usr/local/bin" },
      isExecutableFile: async (candidate) => present.has(candidate),
    });

    expect(resolved).toBe("/usr/local/bin/vercel");
  });

  it("skips empty and relative PATH entries", async () => {
    const present = new Set([
      "vercel",
      "./vercel",
      "node_modules/.bin/vercel",
      "/usr/local/bin/vercel",
    ]);
    const checked: string[] = [];
    const resolved = await findOnPath("vercel", {
      platform: "linux",
      env: { PATH: ":.:./node_modules/.bin:node_modules/.bin:/usr/local/bin" },
      isExecutableFile: async (candidate) => {
        checked.push(candidate);
        return present.has(candidate);
      },
    });

    expect(resolved).toBe("/usr/local/bin/vercel");
    expect(checked).toEqual(["/usr/local/bin/vercel"]);
  });

  it("handles lowercase path/pathext on Windows and rejects drive-relative and UNC paths", async () => {
    const present = new Set([
      "\\relative\\vercel.cmd",
      "\\\\remote-host\\share\\vercel.cmd",
      "C:\\bin\\vercel.cmd",
    ]);
    const checked: string[] = [];
    const resolved = await findOnPath("vercel", {
      platform: "win32",
      env: {
        path: "\\relative;/slash;\\\\remote-host\\share;//remote-host/share;C:\\bin",
        pathext: ".cmd",
      },
      isExecutableFile: async (candidate) => {
        checked.push(candidate);
        return present.has(candidate);
      },
    });

    expect(resolved).toBe("C:\\bin\\vercel.cmd");
    expect(checked).toEqual(["C:\\bin\\vercel.cmd"]);
  });
});
