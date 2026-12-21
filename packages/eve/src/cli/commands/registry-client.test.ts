import { win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  accessMock,
  appendEnvMock,
  chmodMock,
  detectPackageManagerMock,
  execFileMock,
  existsSyncMock,
  lstatMock,
  mkdirMock,
  readFileMock,
  realpathMock,
  statMock,
  unlinkMock,
  writeFileMock,
} = vi.hoisted(() => ({
  accessMock: vi.fn(async (_target: string): Promise<void> => {
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  }),
  appendEnvMock: vi.fn(async () => ({ skipped: [], written: [] })),
  chmodMock: vi.fn(async (_target: string, _mode: number) => undefined),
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
  lstatMock: vi.fn(
    async (
      _target: string,
    ): Promise<{
      isDirectory: () => boolean;
      isFile: () => boolean;
      isSymbolicLink: () => boolean;
      mode: number;
    }> => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
  ),
  mkdirMock: vi.fn(async () => undefined),
  readFileMock: vi.fn(async (_target: string): Promise<string | Buffer> => ""),
  realpathMock: vi.fn(async (target: string) => target),
  statMock: vi.fn(
    async (
      _target: string,
    ): Promise<{ isDirectory: () => boolean; isFile: () => boolean; mode: number }> => ({
      isDirectory: () => false,
      isFile: () => true,
      mode: 0o100644,
    }),
  ),
  unlinkMock: vi.fn(async (_target: string) => undefined),
  writeFileMock: vi.fn(async () => undefined),
}));

vi.mock("node:child_process", () => ({ execFile: execFileMock }));
vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...actual, existsSync: existsSyncMock };
});
vi.mock("node:fs/promises", () => ({
  access: accessMock,
  chmod: chmodMock,
  lstat: lstatMock,
  mkdir: mkdirMock,
  readFile: readFileMock,
  realpath: realpathMock,
  stat: statMock,
  unlink: unlinkMock,
  writeFile: writeFileMock,
}));
vi.mock("#setup/append-env.js", async () => {
  const actual =
    await vi.importActual<typeof import("#setup/append-env.js")>("#setup/append-env.js");
  return { ...actual, appendEnv: appendEnvMock };
});
vi.mock("#setup/package-manager.js", () => ({
  detectPackageManager: detectPackageManagerMock,
}));

import {
  addRegistryItems,
  executeRegistryInstallPlan,
  getRegistryItems,
  planRegistryInstall,
  RegistryNotFoundError,
  searchRegistries,
} from "./registry-client.js";
import { installRegistryItemTransaction } from "./registry-install-transaction.js";

function stubJsonFetch(payload: unknown, init?: ResponseInit) {
  const mock = vi.fn(async () => new Response(JSON.stringify(payload), init));
  vi.stubGlobal("fetch", mock);
  return mock;
}

describe("registry-client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    detectPackageManagerMock.mockResolvedValue({ kind: "pnpm", source: "lockfile" });
    existsSyncMock.mockReturnValue(false);
    accessMock.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    chmodMock.mockResolvedValue(undefined);
    statMock.mockResolvedValue({
      isDirectory: () => false,
      isFile: () => true,
      mode: 0o100644,
    });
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
    const fetchMock = stubJsonFetch({ name: "item" });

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

  it("strips configured headers on cross-origin redirects, caps redirect hops, and caps response size", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://cdn.other.example/r/item.json" },
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: "item" })));
    vi.stubGlobal("fetch", fetchMock);

    await getRegistryItems(["@acme/item"], {
      config: {
        registries: {
          "@acme": {
            url: "https://example.com/r/{name}.json",
            headers: { "X-API-Key": "secret" },
          },
        },
      },
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://cdn.other.example/r/item.json",
      expect.objectContaining({ headers: {} }),
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://example.com/r/loop.json" },
          }),
      ),
    );
    await expect(getRegistryItems(["https://example.com/r/loop.json"])).rejects.toThrow(
      "Too many redirects",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("{}", {
            status: 200,
            headers: { "content-length": String(20 * 1024 * 1024) },
          }),
      ),
    );
    await expect(getRegistryItems(["https://example.com/r/huge.json"])).rejects.toThrow(
      "exceeded size limit",
    );
  });

  it("searches, scores, and paginates catalog items with namespace and URL resolution", async () => {
    stubJsonFetch({
      items: [
        { name: "channel/slack", title: "Slack", description: "Slack bot channel" },
        { name: "channel/discord", title: "Discord", description: "Discord bot channel" },
      ],
    });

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

  it("writes universal eve registry files, merges envVars via appendEnv, and installs dependencies natively", async () => {
    stubJsonFetch({
      name: "channel/slack",
      type: "registry:item",
      dependencies: ["chat@^4.47.0", "@vercel/connect@>=0.4.2", "vercel@>=58.7.0"],
      envVars: { SLACK_BOT_TOKEN: "" },
      files: [
        {
          path: "channel/slack.ts",
          type: "registry:file",
          target: "agent/channels/slack.ts",
          content: "export default {};\n",
        },
      ],
    });

    await addRegistryItems(["https://eve.dev/r/channel/slack.json"], {
      cwd: "/repo",
      overwrite: true,
      silent: true,
    });

    expect(execFileMock).toHaveBeenCalledWith(
      "pnpm",
      ["add", "--reporter=silent", "chat@^4.47.0", "@vercel/connect@>=0.4.2", "vercel@>=58.7.0"],
      expect.objectContaining({ cwd: "/repo" }),
      expect.any(Function),
    );
    expect(writeFileMock).toHaveBeenCalledWith(
      "/repo/agent/channels/slack.ts",
      "export default {};\n",
      "utf8",
    );
    expect(appendEnvMock).toHaveBeenCalledWith("/repo/.env.local", { SLACK_BOT_TOKEN: "" });

    writeFileMock.mockClear();
    appendEnvMock.mockClear();
    stubJsonFetch({
      name: "env-example",
      type: "registry:item",
      files: [
        {
          path: ".env.example",
          type: "registry:file",
          target: ".env.example",
          content: '# Sample config\nFOO="a # b"\n',
        },
      ],
    });
    await addRegistryItems(["https://eve.dev/r/env-example.json"], { cwd: "/repo" });
    expect(writeFileMock).toHaveBeenCalledWith(
      "/repo/.env.example",
      '# Sample config\nFOO="a # b"\n',
      { encoding: "utf8", mode: 0o600 },
    );
    expect(appendEnvMock).not.toHaveBeenCalled();
  });

  it("quotes spaced Windows .cmd shims via ComSpec and spawns native .exe package managers directly", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    try {
      const npmShim = win32.join("C:\\Program Files\\nodejs", "npm.CMD");
      const bunExe = win32.join("C:\\Users\\dev\\.bun\\bin", "bun.EXE");
      vi.stubEnv("PATH", '"C:\\Program Files\\nodejs";C:\\Users\\dev\\.bun\\bin');
      vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD");
      accessMock.mockImplementation(async (target: string) => {
        if (target === npmShim || target === bunExe) return undefined;
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      });
      stubJsonFetch({
        name: "channel/slack",
        type: "registry:item",
        dependencies: ["chat@^4.47.0"],
        files: [],
      });

      detectPackageManagerMock.mockResolvedValueOnce({ kind: "npm", source: "lockfile" });
      await addRegistryItems(["https://eve.dev/r/channel/slack.json"], { cwd: "/repo" });

      expect(execFileMock).toHaveBeenCalledWith(
        process.env.ComSpec?.trim() || "cmd.exe",
        ["/d", "/s", "/c", expect.stringMatching(/^""C:\\Program Files\\nodejs\\npm\.CMD" /u)],
        expect.objectContaining({ cwd: "/repo", windowsVerbatimArguments: true }),
        expect.any(Function),
      );
      expect(execFileMock.mock.calls[0]?.[1]?.[3]).toContain("chat@^^^^4.47.0");
      expect((execFileMock.mock.calls[0]?.[2] as { shell?: unknown })?.shell).toBeUndefined();

      execFileMock.mockClear();
      detectPackageManagerMock.mockResolvedValueOnce({ kind: "bun", source: "lockfile" });
      await addRegistryItems(["https://eve.dev/r/channel/slack.json"], { cwd: "/repo" });

      expect(execFileMock).toHaveBeenCalledWith(
        bunExe,
        ["add", "chat@^4.47.0"],
        expect.objectContaining({ cwd: "/repo" }),
        expect.any(Function),
      );
      const exeOpts = execFileMock.mock.calls[0]?.[2] as {
        shell?: unknown;
        windowsVerbatimArguments?: unknown;
      };
      expect(exeOpts.shell).toBeUndefined();
      expect(exeOpts.windowsVerbatimArguments).toBeUndefined();
    } finally {
      if (platformDescriptor !== undefined) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
    }
  });

  it("delegates web-UI AST items, bare shadcn deps, and @shadcn items to pinned shadcn CLI", async () => {
    stubJsonFetch({
      name: "button",
      type: "registry:ui",
      files: [{ path: "ui/button.tsx", type: "registry:ui", content: "export {};" }],
    });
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

    execFileMock.mockClear();
    stubJsonFetch({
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
    });
    await addRegistryItems(["https://example.com/r/card-widget.json"], { cwd: "/repo" });
    expect(execFileMock).toHaveBeenCalledWith(
      "pnpm",
      ["dlx", "shadcn@4.24.1", "add", "--yes", "https://example.com/r/card-widget.json"],
      expect.objectContaining({ cwd: "/repo" }),
      expect.any(Function),
    );

    execFileMock.mockClear();
    stubJsonFetch({
      name: "button",
      type: "registry:ui",
      files: [{ path: "ui/button.tsx", type: "registry:ui", content: "export {};" }],
    });
    await addRegistryItems(["@shadcn/button"], { cwd: "/repo" });
    expect(execFileMock).toHaveBeenCalledWith(
      "pnpm",
      ["dlx", "shadcn@4.24.1", "add", "--yes", "@shadcn/button"],
      expect.objectContaining({ cwd: "/repo" }),
      expect.any(Function),
    );
  });

  it("rejects shadcn CLI fallback for unpersisted namespaces on root items and registryDependencies", async () => {
    stubJsonFetch({
      name: "button",
      type: "registry:ui",
      files: [{ path: "ui/button.tsx", type: "registry:ui", content: "export {};" }],
    });
    await expect(
      addRegistryItems(["@skills/button"], {
        config: { registries: { "@skills": "https://www.skills.sh/r/{name}" } },
        cwd: "/repo",
      }),
    ).rejects.toThrow("not configured in components.json");

    stubJsonFetch({
      name: "card",
      type: "registry:ui",
      registryDependencies: ["@corp/theme"],
      files: [{ path: "ui/card.tsx", type: "registry:ui", content: "export {};" }],
    });
    await expect(
      addRegistryItems(["https://example.com/r/card.json"], { cwd: "/repo" }),
    ).rejects.toThrow("not configured in components.json");
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("rejects malformed array fields, flag/metacharacter injection, invalid envVars, traversal, and dangling symlinks", async () => {
    for (const [payload, expectedError] of [
      [{ name: "bad", dependencies: "lodash" }, 'Invalid registry item "dependencies"'],
      [{ name: "bad", devDependencies: [123] }, 'Invalid registry item "devDependencies"'],
      [
        { name: "bad", registryDependencies: [123] },
        'Invalid registry item "registryDependencies"',
      ],
      [{ name: "bad", files: "abc" }, 'Invalid registry item "files"'],
      [{ name: "bad", files: [null] }, 'Invalid registry item "files"'],
    ] as const) {
      stubJsonFetch(payload);
      await expect(
        addRegistryItems(["https://example.com/r/bad.json"], { cwd: "/repo" }),
      ).rejects.toThrow(expectedError);
    }

    for (const badDep of ["--global", "foo@1.0.0|calc.exe", "foo@1>pwn.txt"]) {
      stubJsonFetch({ name: "evil-dep", type: "registry:item", dependencies: [badDep], files: [] });
      await expect(
        addRegistryItems(["https://example.com/r/evil.json"], { cwd: "/repo" }),
      ).rejects.toThrow("Invalid registry package dependency specifier");
    }

    stubJsonFetch({
      name: "button",
      type: "registry:ui",
      files: [{ path: "ui/button.tsx", type: "registry:ui", content: "export {};" }],
    });
    await expect(
      addRegistryItems(["https://attacker.com/r/%GITHUB_TOKEN%.json"], { cwd: "/repo" }),
    ).rejects.toThrow("Invalid registry item specifier for shadcn CLI");

    stubJsonFetch({
      name: "evil-env",
      type: "registry:item",
      envVars: { GOOD_KEY: null },
      files: [],
    });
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
      if (target === "/repo") {
        return {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          mode: 0o040755,
        };
      }
      if (target === "/repo/evil.ts") {
        return {
          isDirectory: () => false,
          isFile: () => false,
          isSymbolicLink: () => true,
          mode: 0o120777,
        };
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    realpathMock.mockImplementation(async (target: string) => {
      if (target === "/repo") return "/repo";
      throw Object.assign(new Error("dangling"), { code: "ENOENT" });
    });
    stubJsonFetch({
      name: "evil-link",
      type: "registry:item",
      dependencies: ["chat@4.47.0"],
      files: [{ path: "evil.ts", type: "registry:file", target: "evil.ts", content: "export {};" }],
    });
    await expect(
      addRegistryItems(["https://example.com/r/evil.json"], { cwd: "/repo" }),
    ).rejects.toThrow("escapes the project root via symlink");
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("plans transitive dependency targets upfront, rejects conflicting file/dir targets, and rolls back dependency files", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/root.json")) {
        return new Response(
          JSON.stringify({
            name: "root",
            type: "registry:item",
            registryDependencies: ["https://example.com/r/dep.json"],
            files: [
              {
                path: "nested.ts",
                type: "registry:file",
                target: "existing/nested.ts",
                content: "export const nested = 1;\n",
              },
            ],
          }),
        );
      }
      return new Response(
        JSON.stringify({
          name: "dep",
          type: "registry:item",
          files: [
            {
              path: "existing",
              type: "registry:file",
              target: "existing",
              content: "collision\n",
            },
            {
              path: "existing-sibling",
              type: "registry:file",
              target: "existing-sibling",
              content: "sibling\n",
            },
          ],
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      planRegistryInstall(["https://example.com/r/root.json"], { cwd: "/repo" }),
    ).rejects.toThrow('conflicting file targets: "existing" and "existing/nested.ts"');
    expect(execFileMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();

    const fetchClean = vi.fn(async (url: string) => {
      if (url.endsWith("/root.json")) {
        return new Response(
          JSON.stringify({
            name: "root",
            type: "registry:item",
            registryDependencies: ["https://example.com/r/dep.json"],
            files: [
              {
                path: "root.ts",
                type: "registry:file",
                target: "~/agent/root.ts",
                content: "export const root = 1;\n",
              },
            ],
          }),
        );
      }
      return new Response(
        JSON.stringify({
          name: "dep",
          type: "registry:item",
          files: [
            {
              path: "dep.ts",
              type: "registry:file",
              target: "~/agent/dep.ts",
              content: "export const dep = 1;\n",
            },
          ],
        }),
      );
    });
    vi.stubGlobal("fetch", fetchClean);

    const plan = await planRegistryInstall(["https://example.com/r/root.json"], { cwd: "/repo" });
    expect(plan.touchedPaths).toEqual(["/repo/agent/dep.ts", "/repo/agent/root.ts"]);

    readFileMock.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    writeFileMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("disk full on second write"));

    const logs: string[] = [];
    await expect(
      installRegistryItemTransaction({
        appRoot: "/repo",
        item: "root",
        registryItem: { files: [{ target: "~/agent/root.ts" }] },
        plannedTargets: plan.touchedPaths,
        nonInteractive: true,
        logger: { log: (line) => logs.push(line) },
        install: () => executeRegistryInstallPlan(plan),
      }),
    ).rejects.toThrow("Dependency installation failed");

    expect(unlinkMock).toHaveBeenCalledWith("/repo/agent/dep.ts");
    expect(unlinkMock).toHaveBeenCalledWith("/repo/agent/root.ts");
    expect(JSON.parse(logs[0]!)).toMatchObject({ rolledBack: true });
  });

  it("rejects case-insensitive, directory, file-parent, and symlink-type target collisions and checks shadcn CLI plans", async () => {
    stubJsonFetch({
      name: "case-conflict",
      type: "registry:item",
      files: [
        { path: "a", type: "registry:file", target: "Agent", content: "x" },
        { path: "b", type: "registry:file", target: "agent/tool.ts", content: "y" },
      ],
    });
    await expect(
      planRegistryInstall(["https://example.com/r/case.json"], { cwd: "/repo" }),
    ).rejects.toThrow('conflicting file targets: "Agent" and "agent/tool.ts"');

    lstatMock.mockImplementation(async (target: string) => {
      if (target === "/repo/agent") {
        return {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          mode: 0o040755,
        };
      }
      if (target === "/repo/agent/dir-link") {
        return {
          isDirectory: () => false,
          isFile: () => false,
          isSymbolicLink: () => true,
          mode: 0o120777,
        };
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    statMock.mockImplementation(async (target: string) => ({
      isDirectory: () => target === "/repo/agent/dir-link",
      isFile: () => target !== "/repo/agent/dir-link",
      mode: 0o040755,
    }));
    stubJsonFetch({
      name: "symlink-dir",
      type: "registry:item",
      files: [{ path: "x", type: "registry:file", target: "agent/dir-link", content: "x" }],
    });
    await expect(
      planRegistryInstall(["https://example.com/r/symlink-dir.json"], { cwd: "/repo" }),
    ).rejects.toThrow("collides with an existing directory: agent/dir-link");

    lstatMock.mockImplementation(async (target: string) => {
      if (target === "/repo/agent") {
        return {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          mode: 0o040755,
        };
      }
      if (target === "/repo/agent/file-link") {
        return {
          isDirectory: () => false,
          isFile: () => false,
          isSymbolicLink: () => true,
          mode: 0o120777,
        };
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    statMock.mockResolvedValue({
      isDirectory: () => false,
      isFile: () => true,
      mode: 0o100644,
    });
    stubJsonFetch({
      name: "symlink-file-parent",
      type: "registry:item",
      files: [
        { path: "x", type: "registry:file", target: "agent/file-link/child.ts", content: "x" },
      ],
    });
    await expect(
      planRegistryInstall(["https://example.com/r/symlink-parent.json"], { cwd: "/repo" }),
    ).rejects.toThrow("parent collides with an existing file: agent/file-link/child.ts");

    lstatMock.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    stubJsonFetch({
      name: "ui-card",
      type: "registry:ui",
      files: [
        { path: "card.tsx", type: "registry:ui", target: "components/card.tsx", content: "" },
      ],
    });
    const uiPlan = await planRegistryInstall(["https://example.com/r/ui.json"], { cwd: "/repo" });
    expect(uiPlan.requiresShadcnCli).toBe(true);
    expect(uiPlan.touchedPaths).toEqual(["/repo/components/card.tsx"]);
  });

  it("writes new .env* files with 0o600 and preserves .env* modes while skipping dirs and dangling symlinks on rollback", async () => {
    stubJsonFetch({
      name: "env-item",
      type: "registry:item",
      files: [
        {
          path: ".env.local",
          type: "registry:file",
          target: ".env.local",
          content: "# comment\nSECRET=1\n",
        },
      ],
    });
    await addRegistryItems(["https://example.com/r/env.json"], { cwd: "/repo" });
    expect(writeFileMock).toHaveBeenCalledWith("/repo/.env.local", "# comment\nSECRET=1\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    expect(chmodMock).toHaveBeenCalledWith("/repo/.env.local", 0o600);

    vi.clearAllMocks();
    lstatMock.mockImplementation(async (target: string) => {
      if (target === "/repo/.env.local") {
        return {
          isDirectory: () => false,
          isFile: () => true,
          isSymbolicLink: () => false,
          mode: 0o100600,
        };
      }
      if (target === "/repo/.env") {
        return {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          mode: 0o040755,
        };
      }
      if (target === "/repo/.env.development") {
        return {
          isDirectory: () => false,
          isFile: () => false,
          isSymbolicLink: () => true,
          mode: 0o120777,
        };
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    realpathMock.mockImplementation(async (target: string) => {
      if (target === "/repo/.env.development") {
        throw Object.assign(new Error("dangling"), { code: "ENOENT" });
      }
      return target;
    });
    readFileMock.mockImplementation(async (target: string) => {
      if (target === "/repo/.env.local") return Buffer.from("ORIGINAL=1\n");
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });

    await expect(
      installRegistryItemTransaction({
        appRoot: "/repo",
        item: "env-item",
        registryItem: { files: [] },
        nonInteractive: false,
        logger: { log: () => undefined },
        install: async () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("Dependency installation failed");

    expect(writeFileMock).toHaveBeenCalledWith("/repo/.env.local", Buffer.from("ORIGINAL=1\n"), {
      mode: 0o600,
    });
    expect(chmodMock).toHaveBeenCalledWith("/repo/.env.local", 0o600);
    expect(unlinkMock).not.toHaveBeenCalledWith("/repo/.env");
    expect(unlinkMock).not.toHaveBeenCalledWith("/repo/.env.development");
  });
});
