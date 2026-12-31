import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import type { ConfigEnv, ProxyOptions, UserConfig } from "vite";

import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { resolveSharedEveDevServer } from "#framework/eve-server.js";

import { eveVite } from "./index.js";

vi.mock("#framework/eve-server.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#framework/eve-server.js")>()),
  resolveSharedEveDevServer: vi.fn(),
}));

const resolveSharedEveDevServerMock = vi.mocked(resolveSharedEveDevServer);
const createTemporaryDirectory = useTemporaryDirectories();

describe("eveVite", () => {
  it("mounts each workspace agent under /eve/<name>/v1 and strips the name for its server", async () => {
    const root = await createTemporaryDirectory("eve-vite-");
    await writeFile(join(root, "package.json"), JSON.stringify({ dependencies: { eve: "*" } }));
    await Promise.all([
      mkdir(join(root, "agents", "support", "agent"), { recursive: true }),
      mkdir(join(root, "agents", "research", "agent"), { recursive: true }),
    ]);
    resolveSharedEveDevServerMock
      .mockResolvedValueOnce({ origin: "http://127.0.0.1:4002" })
      .mockResolvedValueOnce({ origin: "http://127.0.0.1:4001" });
    const config = eveVite().config as {
      handler: (config: UserConfig, env: ConfigEnv) => Promise<UserConfig>;
    };

    const result = await config.handler({ root }, { command: "serve", mode: "development" });

    expect(resolveSharedEveDevServerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        appRoot: join(root, "agents", "support"),
        workspaceAgentName: "support",
      }),
    );
    const proxy = result.server?.proxy as Record<string, ProxyOptions>;
    const researchKey = "^\\/eve\\/research\\/v1(?:/|\\?|$)";
    const supportKey = "^\\/eve\\/support\\/v1(?:/|\\?|$)";
    expect(Object.keys(proxy).sort()).toEqual([researchKey, supportKey]);
    expect(proxy[supportKey]?.target).toBe("http://127.0.0.1:4001");
    expect(proxy[supportKey]?.rewrite?.("/eve/support/v1/sessions?x=1")).toBe(
      "/eve/v1/sessions?x=1",
    );
    expect(new RegExp(supportKey).test("/eve/support/v1foo")).toBe(false);
    expect(new RegExp(supportKey).test("/eve/support/v1/session")).toBe(true);
  });
});
