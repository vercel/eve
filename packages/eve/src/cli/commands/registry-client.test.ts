import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { execFileMock, existsSyncMock, mkdirMock, readFileMock, writeFileMock } = vi.hoisted(() => ({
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
  existsSyncMock: vi.fn(() => false),
  mkdirMock: vi.fn(async () => undefined),
  readFileMock: vi.fn(async () => ""),
  writeFileMock: vi.fn(async () => undefined),
}));

vi.mock("node:child_process", () => ({ execFile: execFileMock }));
vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...actual, existsSync: existsSyncMock };
});
vi.mock("node:fs/promises", () => ({
  mkdir: mkdirMock,
  readFile: readFileMock,
  writeFile: writeFileMock,
}));
vi.mock("#setup/package-manager.js", () => ({
  detectPackageManager: vi.fn(async () => ({ kind: "pnpm", source: "lockfile" })),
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
    existsSyncMock.mockReturnValue(false);
    readFileMock.mockResolvedValue("");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("throws RegistryNotFoundError with code NOT_FOUND on 404", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Not Found", { status: 404 })),
    );

    const error = await getRegistryItems(["https://eve.dev/r/missing.json"]).catch(
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(RegistryNotFoundError);
    expect((error as RegistryNotFoundError).code).toBe("NOT_FOUND");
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
              dependencies: ["chat@4.47.0"],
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
      ["add", "--reporter=silent", "chat@4.47.0"],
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

  it("delegates third-party web-UI AST items to the shadcn CLI on demand", async () => {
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
        "shadcn@latest",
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

  it("rejects registry file targets that escape the project root", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              name: "evil",
              type: "registry:item",
              files: [
                {
                  path: "evil.ts",
                  type: "registry:file",
                  target: "../outside.ts",
                  content: "export {};",
                },
              ],
            }),
          ),
      ),
    );

    await expect(
      addRegistryItems(["https://example.com/r/evil.json"], { cwd: "/repo" }),
    ).rejects.toThrow("escapes the project root");
  });
});
