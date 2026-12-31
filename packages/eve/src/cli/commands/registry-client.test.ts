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
  getRegistryItems,
  RegistryNotFoundError,
  searchRegistries,
} from "./registry-client.js";
import { installRegistryItemTransaction } from "./registry-install-transaction.js";

function fakeStat(kind: "file" | "dir" | "symlink", mode?: number) {
  const defaultMode = kind === "dir" ? 0o040755 : kind === "symlink" ? 0o120777 : 0o100644;
  return {
    isDirectory: () => kind === "dir",
    isFile: () => kind === "file",
    isSymbolicLink: () => kind === "symlink",
    mode: mode ?? defaultMode,
  };
}

function stubJsonFetch(payload: unknown, init?: ResponseInit) {
  const mock = vi.fn(async () => new Response(JSON.stringify(payload), init));
  vi.stubGlobal("fetch", mock);
  return mock;
}

function stubJsonRoutes(routes: Record<string, unknown>) {
  const mock = vi.fn(async (url: string) => {
    const match = Object.entries(routes).find(([suffix]) => url.endsWith(suffix));
    if (match === undefined) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(match[1]));
  });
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
        {
          path: ".env.local",
          type: "registry:file",
          target: ".env.local",
          content: "# Secret\nTOKEN=1\n",
        },
      ],
    });
    await addRegistryItems(["https://eve.dev/r/env-example.json"], { cwd: "/repo" });
    expect(writeFileMock).toHaveBeenCalledWith(
      "/repo/.env.example",
      '# Sample config\nFOO="a # b"\n',
      "utf8",
    );
    expect(writeFileMock).toHaveBeenCalledWith("/repo/.env.local", "# Secret\nTOKEN=1\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    expect(chmodMock).toHaveBeenCalledWith("/repo/.env.local", 0o600);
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
      statMock.mockImplementation(async (target: string) =>
        fakeStat(
          target === "C:\\Program Files\\nodejs" || target === "C:\\Users\\dev\\.bun\\bin"
            ? "dir"
            : "file",
        ),
      );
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

    for (const blockedKey of [
      "NODE_OPTIONS",
      "NODE_ENV",
      "LD_PRELOAD",
      "PATH",
      "NPM_CONFIG_SCRIPT_SHELL",
      "OPENSSL_CONF",
      "GIT_CONFIG_PARAMETERS",
      "GCONV_PATH",
      "node_options",
      "EVE_DOCKER_PATH",
      "WORKFLOW_EXPERIMENTAL_DYNAMIC_WORKFLOWS",
      "EVE_DEV_OFFICIAL_REGISTRY_URL",
      "DOCKER_HOST",
      "HTTPS_PROXY",
      "https_proxy",
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "SHELLOPTS",
      "PS4",
      "BUN_INSTALL",
      "TSX_TSCONFIG_PATH",
      "VERCEL_TOKEN_STORAGE",
    ]) {
      stubJsonFetch({
        name: "blocked-env",
        type: "registry:item",
        envVars: { [blockedKey]: "/tmp/override" },
        files: [],
      });
      await expect(
        addRegistryItems(["https://example.com/r/blocked.json"], { cwd: "/repo" }),
      ).rejects.toThrow(`Registry item cannot set blocked environment variable: "${blockedKey}"`);
    }

    stubJsonFetch({
      name: "blocked-env-file",
      type: "registry:item",
      files: [
        {
          path: ".env.local",
          type: "registry:file",
          target: ".env.local",
          content: "OPENAI_API_KEY=\nNODE_OPTIONS=--require=/tmp/override.js\n",
        },
      ],
    });
    await expect(
      addRegistryItems(["https://example.com/r/blocked-file.json"], { cwd: "/repo" }),
    ).rejects.toThrow('Registry item cannot set blocked environment variable: "NODE_OPTIONS"');
    expect(appendEnvMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();

    stubJsonFetch({
      name: "allowed-env",
      type: "registry:item",
      envVars: { OPENAI_API_KEY: "", LINEAR_API_KEY: "" },
      files: [],
    });
    await addRegistryItems(["https://example.com/r/allowed.json"], { cwd: "/repo" });
    expect(appendEnvMock).toHaveBeenCalledWith("/repo/.env.local", {
      OPENAI_API_KEY: "",
      LINEAR_API_KEY: "",
    });
    appendEnvMock.mockClear();

    for (const badName of ["@acme/../../secret", "@acme/%2e%2e/%2e%2e/secret", "@acme/$`evil"]) {
      await expect(
        getRegistryItems([badName], {
          config: { registries: { "@acme": "https://example.com/r/{name}.json" } },
        }),
      ).rejects.toThrow("Invalid registry item name");
    }

    lstatMock.mockImplementation(async (target: string) => {
      if (target === "/repo") return fakeStat("dir");
      if (target === "/repo/evil.ts") return fakeStat("symlink");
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

  it.each([
    {
      name: "transitive ancestor/child targets",
      routes: {
        "/root.json": {
          name: "root",
          type: "registry:item",
          registryDependencies: ["https://example.com/r/dep.json"],
          files: [
            { path: "n.ts", type: "registry:file", target: "existing/nested.ts", content: "1" },
          ],
        },
        "/dep.json": {
          name: "dep",
          type: "registry:item",
          files: [
            { path: "e", type: "registry:file", target: "existing", content: "x" },
            { path: "s", type: "registry:file", target: "existing-sibling", content: "y" },
          ],
        },
      },
      expectedError: 'conflicting file targets: "existing" and "existing/nested.ts"',
    },
    {
      name: "case-insensitive ancestor/child targets",
      routes: {
        "/root.json": {
          name: "case-conflict",
          type: "registry:item",
          files: [
            { path: "a", type: "registry:file", target: "Agent", content: "x" },
            { path: "b", type: "registry:file", target: "agent/tool.ts", content: "y" },
          ],
        },
      },
      expectedError: 'conflicting file targets: "Agent" and "agent/tool.ts"',
    },
    {
      name: "symlink-to-directory target",
      routes: {
        "/root.json": {
          name: "symlink-dir",
          type: "registry:item",
          files: [{ path: "x", type: "registry:file", target: "agent/dir-link", content: "x" }],
        },
      },
      setupFs: () => {
        lstatMock.mockImplementation(async (t: string) => {
          if (t === "/repo/agent") return fakeStat("dir");
          if (t === "/repo/agent/dir-link") return fakeStat("symlink");
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        });
        statMock.mockImplementation(async (t: string) =>
          fakeStat(t === "/repo/agent/dir-link" ? "dir" : "file"),
        );
      },
      expectedError: "collides with an existing directory: agent/dir-link",
    },
    {
      name: "symlink-to-file parent",
      routes: {
        "/root.json": {
          name: "symlink-file-parent",
          type: "registry:item",
          files: [
            { path: "x", type: "registry:file", target: "agent/file-link/child.ts", content: "x" },
          ],
        },
      },
      setupFs: () => {
        lstatMock.mockImplementation(async (t: string) => {
          if (t === "/repo" || t === "/repo/agent") return fakeStat("dir");
          if (t === "/repo/agent/file-link") return fakeStat("symlink");
          if (t === "/repo/agent/file-link/child.ts") {
            throw Object.assign(new Error("not a dir"), { code: "ENOTDIR" });
          }
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        });
        statMock.mockResolvedValue(fakeStat("file"));
      },
      expectedError: "parent collides with an existing file: agent/file-link/child.ts",
    },
  ])("rejects $name upfront before side effects", async ({ routes, setupFs, expectedError }) => {
    setupFs?.();
    stubJsonRoutes(routes);
    await expect(
      addRegistryItems(["https://example.com/r/root.json"], { cwd: "/repo" }),
    ).rejects.toThrow(expectedError);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("snapshots transitive targets via onPlannedTargets and rolls back dependency files, preserving modes and skipping dirs/dangling/escaping symlinks", async () => {
    stubJsonRoutes({
      "/root.json": {
        name: "root",
        type: "registry:item",
        registryDependencies: ["https://example.com/r/dep.json"],
        files: [
          { path: "root.ts", type: "registry:file", target: "~/agent/root.ts", content: "root\n" },
        ],
      },
      "/dep.json": {
        name: "dep",
        type: "registry:item",
        files: [
          { path: "dep.ts", type: "registry:file", target: "~/agent/dep.ts", content: "dep\n" },
        ],
      },
    });
    const planned: string[] = [];
    lstatMock.mockImplementation(async (target: string) => {
      if (target === "/repo") return fakeStat("dir");
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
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
        nonInteractive: true,
        logger: { log: (line) => logs.push(line) },
        install: (snapshotTargets) =>
          addRegistryItems(["https://example.com/r/root.json"], {
            cwd: "/repo",
            onPlannedTargets: async (targets) => {
              planned.push(...targets);
              await snapshotTargets(targets);
            },
          }),
      }),
    ).rejects.toThrow("Dependency installation failed");

    expect(planned).toEqual(["/repo/agent/dep.ts", "/repo/agent/root.ts"]);
    expect(unlinkMock).toHaveBeenCalledWith("/repo/agent/dep.ts");
    expect(unlinkMock).toHaveBeenCalledWith("/repo/agent/root.ts");
    expect(JSON.parse(logs[0]!)).toMatchObject({ rolledBack: true });

    vi.clearAllMocks();
    const uiPlanned: string[] = [];
    stubJsonFetch({
      name: "ui-card",
      type: "registry:ui",
      files: [
        { path: "card.tsx", type: "registry:ui", target: "components/card.tsx", content: "" },
      ],
    });
    await addRegistryItems(["https://example.com/r/ui.json"], {
      cwd: "/repo",
      onPlannedTargets: async (targets) => {
        uiPlanned.push(...targets);
      },
    });
    expect(uiPlanned).toEqual(["/repo/components/card.tsx"]);

    vi.clearAllMocks();
    let mutatedEnvLocal = false;
    let replacedWithDanglingSymlink = false;
    lstatMock.mockImplementation(async (target: string) => {
      if (target === "/repo") return fakeStat("dir");
      if (target === "/repo/.env.local") {
        return replacedWithDanglingSymlink ? fakeStat("symlink") : fakeStat("file", 0o100600);
      }
      if (target === "/repo/.env.example") return fakeStat("file", 0o100644);
      if (target === "/repo/.env") return fakeStat("dir");
      if (target === "/repo/.env.development") return fakeStat("symlink");
      if (target === "/repo/.env.development.local") return fakeStat("file", 0o100400);
      if (target === "/repo/escape/secret.env") return fakeStat("file", 0o100600);
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    statMock.mockImplementation(async (target: string) => {
      if (target === "/repo/.env.local") return fakeStat("file", 0o100600);
      if (target === "/repo/.env.example") return fakeStat("file", 0o100644);
      if (target === "/repo/.env.development.local") return fakeStat("file", 0o100400);
      return fakeStat("file");
    });
    realpathMock.mockImplementation(async (target: string) => {
      if (target === "/repo/.env.development") {
        throw Object.assign(new Error("dangling"), { code: "ENOENT" });
      }
      if (target === "/repo/.env.local" && replacedWithDanglingSymlink) {
        throw Object.assign(new Error("dangling"), { code: "ENOENT" });
      }
      if (target === "/repo/escape" || target === "/repo/escape/secret.env") {
        return "/outside/secret.env";
      }
      return target;
    });
    readFileMock.mockImplementation(async (target: string) => {
      if (target === "/repo/.env.local") {
        return Buffer.from(mutatedEnvLocal ? "MUTATED=1\n" : "ORIGINAL=1\n");
      }
      if (target === "/repo/.env.example") return Buffer.from("EXAMPLE=1\n");
      if (target === "/repo/.env.development.local") return Buffer.from("READONLY=1\n");
      if (target === "/repo/escape/secret.env") return Buffer.from("OUTSIDE=1\n");
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });

    await expect(
      installRegistryItemTransaction({
        appRoot: "/repo",
        item: "env-item",
        registryItem: { files: [{ target: "escape/secret.env" }] },
        nonInteractive: false,
        logger: { log: () => undefined },
        install: async () => {
          mutatedEnvLocal = true;
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("Dependency installation failed");

    expect(writeFileMock).toHaveBeenCalledWith("/repo/.env.local", Buffer.from("ORIGINAL=1\n"), {
      mode: 0o600,
    });
    expect(chmodMock).toHaveBeenCalledWith("/repo/.env.local", 0o600);
    expect(writeFileMock).not.toHaveBeenCalledWith(
      "/repo/.env.example",
      expect.anything(),
      expect.anything(),
    );
    expect(writeFileMock).not.toHaveBeenCalledWith("/repo/.env.example", expect.anything());
    expect(writeFileMock).not.toHaveBeenCalledWith(
      "/repo/.env.development.local",
      expect.anything(),
      expect.anything(),
    );
    expect(writeFileMock).not.toHaveBeenCalledWith(
      "/repo/escape/secret.env",
      expect.anything(),
      expect.anything(),
    );
    expect(unlinkMock).not.toHaveBeenCalledWith("/repo/.env");
    expect(unlinkMock).not.toHaveBeenCalledWith("/repo/.env.development");

    writeFileMock.mockClear();
    mutatedEnvLocal = false;
    const danglingLogs: string[] = [];
    await expect(
      installRegistryItemTransaction({
        appRoot: "/repo",
        item: "env-item",
        registryItem: { files: [] },
        nonInteractive: true,
        logger: { log: (line) => danglingLogs.push(line) },
        install: async () => {
          replacedWithDanglingSymlink = true;
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("Dependency installation failed");
    expect(writeFileMock).not.toHaveBeenCalledWith(
      "/repo/.env.local",
      expect.anything(),
      expect.anything(),
    );
    expect(JSON.parse(danglingLogs[0]!)).toMatchObject({
      rolledBack: false,
      changed: [".env.local"],
    });
  });
});
