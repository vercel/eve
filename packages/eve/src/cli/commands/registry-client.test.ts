import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  detectPackageManagerMock,
  execFileMock,
  existsSyncMock,
  lstatMock,
  mkdirMock,
  readFileMock,
  realpathMock,
  statSyncMock,
  writeFileMock,
} = vi.hoisted(() => ({
  detectPackageManagerMock: vi.fn(async () => ({ kind: "pnpm", source: "lockfile" })),
  execFileMock: vi.fn(
    (
      _cmd: string,
      _args: string[],
      _opts: unknown,
      cb: (err: null, out: { stdout: string; stderr: string }) => void,
    ) => {
      cb(null, { stdout: "", stderr: "" });
    },
  ),
  existsSyncMock: vi.fn((_target: string) => false),
  lstatMock: vi.fn(async (_target: string): Promise<{ isSymbolicLink: () => boolean }> => {
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  }),
  mkdirMock: vi.fn(async () => undefined),
  readFileMock: vi.fn(async () => ""),
  realpathMock: vi.fn(async (target: string) => target),
  statSyncMock: vi.fn((_target: string) => ({ isFile: () => true })),
  writeFileMock: vi.fn(async () => undefined),
}));

vi.mock("node:child_process", () => ({ execFile: execFileMock }));
vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...actual, existsSync: existsSyncMock, statSync: statSyncMock };
});
vi.mock("node:fs/promises", () => ({
  lstat: lstatMock,
  mkdir: mkdirMock,
  readFile: readFileMock,
  realpath: realpathMock,
  writeFile: writeFileMock,
}));
vi.mock("#setup/package-manager.js", () => ({
  detectPackageManager: detectPackageManagerMock,
}));

import {
  addRegistryItems,
  getRegistryItems,
  RegistryNotFoundError,
  searchRegistries,
} from "./registry-client.js";

describe("registry-client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    detectPackageManagerMock.mockResolvedValue({ kind: "pnpm", source: "lockfile" });
    existsSyncMock.mockReturnValue(false);
    statSyncMock.mockReturnValue({ isFile: () => true });
    lstatMock.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    readFileMock.mockResolvedValue("");
    realpathMock.mockImplementation(async (target: string) => target);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("expands lowercase and mixed-case environment variable names in registry headers", async () => {
    vi.stubEnv("registry_token", "tok_lower_123");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ name: "item" })));
    vi.stubGlobal("fetch", fetchMock);

    await getRegistryItems(["@acme/item"], {
      config: {
        registries: {
          "@acme": {
            url: "https://example.com/r/{name}.json",
            headers: { Authorization: "Bearer ${registry_token}" },
          },
        },
      },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://example.com/r/item.json",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok_lower_123" },
      }),
    );
  });

  it("throws RegistryNotFoundError with code NOT_FOUND on 404 without leaking query params", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Not Found", { status: 404 })),
    );

    const error = await getRegistryItems(["https://eve.dev/r/missing.json?token=secret123"]).catch(
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(RegistryNotFoundError);
    expect((error as RegistryNotFoundError).code).toBe("NOT_FOUND");
    expect((error as Error).message).not.toContain("secret123");
  });

  it("searches, scores, and paginates catalog items with namespace and URL resolution", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              items: [
                { name: "channel/slack", title: "Slack", description: "Slack bot channel" },
                { name: "channel/discord", title: "Discord", description: "Discord bot channel" },
              ],
            }),
          ),
      ),
    );

    const result = await searchRegistries(["https://eve.dev/r/registry.json"], {
      query: "slack",
      limit: 5,
    });

    expect(result.pagination).toEqual({ total: 1, offset: 0, limit: 5, hasMore: false });
    expect(result.items).toEqual([
      {
        name: "channel/slack",
        title: "Slack",
        description: "Slack bot channel",
        registry: "https://eve.dev/r/registry.json",
        addCommandArgument: "https://eve.dev/r/channel/slack.json",
      },
    ]);
  });

  it("writes universal eve registry files, merges envVars, and installs dependencies natively", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              name: "channel/slack",
              type: "registry:item",
              dependencies: ["chat@^4.47.0"],
              envVars: { SLACK_BOT_TOKEN: "" },
              files: [
                {
                  path: "channel/slack.ts",
                  type: "registry:file",
                  target: "agent/channels/slack.ts",
                  content: "export default {};\n",
                },
              ],
            }),
          ),
      ),
    );

    await addRegistryItems(["https://eve.dev/r/channel/slack.json"], {
      cwd: "/repo",
      overwrite: true,
      silent: true,
    });

    expect(execFileMock).toHaveBeenCalledWith(
      "pnpm",
      ["add", "--reporter=silent", "chat@^4.47.0"],
      expect.objectContaining({ cwd: "/repo" }),
      expect.any(Function),
    );
    expect(writeFileMock).toHaveBeenCalledWith(
      "/repo/agent/channels/slack.ts",
      "export default {};\n",
      "utf8",
    );
    expect(writeFileMock).toHaveBeenCalledWith("/repo/.env.local", "SLACK_BOT_TOKEN=\n", "utf8");
  });

  it("invokes Windows .cmd shims via ComSpec and spawns native .exe package managers directly", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    try {
      const pnpmShim = join("/win-shims", "pnpm.cmd");
      const bunExe = join("/win-bun", "bun.exe");
      vi.stubEnv("PATH", "/win-shims;/win-bun");
      vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD");
      existsSyncMock.mockImplementation(
        (target: string) => target === pnpmShim || target === bunExe,
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                name: "channel/slack",
                type: "registry:item",
                dependencies: ["chat@^4.47.0"],
                files: [],
              }),
            ),
        ),
      );

      await addRegistryItems(["https://eve.dev/r/channel/slack.json"], { cwd: "/repo" });

      expect(execFileMock).toHaveBeenCalledWith(
        process.env.ComSpec?.trim() || "cmd.exe",
        ["/d", "/s", "/c", expect.stringContaining("chat@^^^^4.47.0")],
        expect.objectContaining({ cwd: "/repo", windowsVerbatimArguments: true }),
        expect.any(Function),
      );
      const shimOpts = execFileMock.mock.calls[0]?.[2] as { shell?: unknown } | undefined;
      expect(shimOpts?.shell).toBeUndefined();

      execFileMock.mockClear();
      detectPackageManagerMock.mockResolvedValueOnce({ kind: "bun", source: "lockfile" });

      await addRegistryItems(["https://eve.dev/r/channel/slack.json"], { cwd: "/repo" });

      expect(execFileMock).toHaveBeenCalledWith(
        bunExe,
        ["add", "chat@^4.47.0"],
        expect.objectContaining({ cwd: "/repo" }),
        expect.any(Function),
      );
      const exeOpts = execFileMock.mock.calls[0]?.[2] as
        | { shell?: unknown; windowsVerbatimArguments?: unknown }
        | undefined;
      expect(exeOpts?.shell).toBeUndefined();
      expect(exeOpts?.windowsVerbatimArguments).toBeUndefined();
    } finally {
      if (platformDescriptor !== undefined) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
    }
  });

  it("delegates third-party web-UI AST items to the pinned shadcn CLI on demand", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              name: "button",
              type: "registry:ui",
              files: [{ path: "ui/button.tsx", type: "registry:ui", content: "export {};" }],
            }),
          ),
      ),
    );

    await addRegistryItems(["https://ui.shadcn.com/r/styles/new-york/button.json"], {
      cwd: "/repo",
      overwrite: true,
    });

    expect(execFileMock).toHaveBeenCalledWith(
      "pnpm",
      [
        "dlx",
        "shadcn@4.24.1",
        "add",
        "--yes",
        "--overwrite",
        "https://ui.shadcn.com/r/styles/new-york/button.json",
      ],
      expect.objectContaining({ cwd: "/repo" }),
      expect.any(Function),
    );
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("delegates bare shadcn registryDependencies and built-in @shadcn items to the pinned shadcn CLI", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              name: "card-widget",
              type: "registry:item",
              registryDependencies: ["utils"],
              files: [
                {
                  path: "card-widget.tsx",
                  type: "registry:file",
                  target: "components/card-widget.tsx",
                  content: "export {};",
                },
              ],
            }),
          ),
      ),
    );

    await addRegistryItems(["https://example.com/r/card-widget.json"], { cwd: "/repo" });
    expect(execFileMock).toHaveBeenCalledWith(
      "pnpm",
      ["dlx", "shadcn@4.24.1", "add", "--yes", "https://example.com/r/card-widget.json"],
      expect.objectContaining({ cwd: "/repo" }),
      expect.any(Function),
    );

    execFileMock.mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              name: "button",
              type: "registry:ui",
              files: [{ path: "ui/button.tsx", type: "registry:ui", content: "export {};" }],
            }),
          ),
      ),
    );

    await addRegistryItems(["@shadcn/button"], { cwd: "/repo" });
    expect(execFileMock).toHaveBeenCalledWith(
      "pnpm",
      ["dlx", "shadcn@4.24.1", "add", "--yes", "@shadcn/button"],
      expect.objectContaining({ cwd: "/repo" }),
      expect.any(Function),
    );
  });

  it("rejects shadcn CLI fallback for in-memory-only namespaces absent from components.json", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              name: "button",
              type: "registry:ui",
              files: [{ path: "ui/button.tsx", type: "registry:ui", content: "export {};" }],
            }),
          ),
      ),
    );

    await expect(
      addRegistryItems(["@skills/button"], {
        config: { registries: { "@skills": "https://www.skills.sh/r/{name}" } },
        cwd: "/repo",
      }),
    ).rejects.toThrow("not configured in components.json");
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("rejects flag/metacharacter injection, non-string envVars, encoded traversal, and dangling symlinks", async () => {
    for (const badDep of ["--global", "foo@1.0.0|calc.exe", "foo@1>pwn.txt"]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                name: "evil-dep",
                type: "registry:item",
                dependencies: [badDep],
                files: [],
              }),
            ),
        ),
      );
      await expect(
        addRegistryItems(["https://example.com/r/evil.json"], { cwd: "/repo" }),
      ).rejects.toThrow("Invalid registry package dependency specifier");
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              name: "button",
              type: "registry:ui",
              files: [{ path: "ui/button.tsx", type: "registry:ui", content: "export {};" }],
            }),
          ),
      ),
    );
    await expect(
      addRegistryItems(["https://attacker.com/r/%GITHUB_TOKEN%.json"], { cwd: "/repo" }),
    ).rejects.toThrow("Invalid registry item specifier for shadcn CLI");

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              name: "evil-env",
              type: "registry:item",
              envVars: { GOOD_KEY: null },
              files: [],
            }),
          ),
      ),
    );
    await expect(
      addRegistryItems(["https://example.com/r/evil.json"], { cwd: "/repo" }),
    ).rejects.toThrow("Invalid registry environment variable value");

    for (const badName of ["@acme/../../secret", "@acme/%2e%2e/%2e%2e/secret", "@acme/$`evil"]) {
      await expect(
        getRegistryItems([badName], {
          config: { registries: { "@acme": "https://example.com/r/{name}.json" } },
        }),
      ).rejects.toThrow("Invalid registry item name");
    }

    lstatMock.mockImplementation(async (target: string) => {
      if (target === "/repo") return { isSymbolicLink: () => false };
      if (target === "/repo/evil.ts") return { isSymbolicLink: () => true };
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    realpathMock.mockImplementation(async (target: string) => {
      if (target === "/repo") return "/repo";
      throw Object.assign(new Error("dangling"), { code: "ENOENT" });
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              name: "evil-link",
              type: "registry:item",
              dependencies: ["chat@4.47.0"],
              files: [
                {
                  path: "evil.ts",
                  type: "registry:file",
                  target: "evil.ts",
                  content: "export {};",
                },
              ],
            }),
          ),
      ),
    );
    await expect(
      addRegistryItems(["https://example.com/r/evil.json"], { cwd: "/repo" }),
    ).rejects.toThrow("escapes the project root via symlink");
    expect(execFileMock).not.toHaveBeenCalled();
  });
});
