import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { buildApplication } from "#internal/build/host/build-application.js";
import { EVE_HEALTH_ROUTE_PATH } from "#protocol/routes.js";
import { normalizeInlineSandbox } from "#sandbox/inline-sandbox.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import {
  deriveEveWorldQueueTopic,
  EVE_HOST_ENV,
  EVE_WORLD_QUEUE_ROUTE_PATH,
} from "#shared/host-mode.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const createTempDir = useTemporaryDirectories();

async function createMinimalApp(root: string): Promise<void> {
  await mkdir(join(root, "agent"), { recursive: true });
  await writeFile(
    join(root, "package.json"),
    `${JSON.stringify({ name: "world-dogfood-app", private: true, type: "module" }, null, 2)}\n`,
  );
  await writeFile(
    join(root, "agent", "agent.ts"),
    [
      "export default {",
      '  name: "world-dogfood",',
      '  model: "anthropic/claude-sonnet-4-5",',
      "};",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(root, "agent", "instructions.md"),
    "You are a helpful dogfooding assistant.\n",
  );
}

describe("buildApplication with --host world", () => {
  const originalVercel = process.env.VERCEL;

  afterEach(() => {
    if (originalVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = originalVercel;
  });

  it("emits Vercel Build Output API v3 with world-queue.func and no workflow flow.func", async () => {
    const appRoot = await createTempDir("eve-world-host-vercel-");
    await createMinimalApp(appRoot);

    process.env.VERCEL = "1";
    const outputDir = await buildApplication(appRoot, {
      host: "world",
      skipSandboxPrewarm: true,
    });

    const queueFuncDir = join(
      outputDir,
      "functions",
      `${EVE_WORLD_QUEUE_ROUTE_PATH.slice(1)}.func`,
    );
    const workflowFlowFuncDir = join(
      outputDir,
      "functions",
      ".well-known",
      "workflow",
      "v1",
      "flow.func",
    );

    expect(existsSync(join(queueFuncDir, "index.mjs"))).toBe(true);
    expect(existsSync(workflowFlowFuncDir)).toBe(false);

    const vcConfig = JSON.parse(
      await readFile(join(queueFuncDir, ".vc-config.json"), "utf8"),
    ) as {
      environment: Record<string, string>;
      experimentalTriggers: Array<Record<string, unknown>>;
      maxDuration: string;
    };
    expect(vcConfig.maxDuration).toBe("max");
    expect(vcConfig.environment[EVE_HOST_ENV]).toBe("world");
    expect(vcConfig.experimentalTriggers).toEqual([
      {
        consumer: "default",
        initialDelaySeconds: 0,
        retryAfterSeconds: 5,
        topic: deriveEveWorldQueueTopic("world-dogfood"),
        type: "queue/v2beta",
      },
    ]);
  }, 60_000);

  it("builds a standalone Node server in world mode whose built-in health route responds ready", async () => {
    const appRoot = await createTempDir("eve-world-host-node-");
    await createMinimalApp(appRoot);

    delete process.env.VERCEL;
    const outputDir = await buildApplication(appRoot, {
      host: "world",
      skipSandboxPrewarm: true,
    });

    const serverAppPath = join(outputDir, "server", "server-app.mjs");
    expect(existsSync(serverAppPath)).toBe(true);

    const serverApp = (await import(pathToFileURL(serverAppPath).href)) as {
      default: { fetch(req: Request): Promise<Response> };
    };
    const res = await serverApp.default.fetch(
      new Request(`http://localhost${EVE_HEALTH_ROUTE_PATH}`),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      host: "world",
      ok: true,
      status: "ready",
    });
  }, 60_000);

  it("falls back to a writable tmpdir cache when normalizeInlineSandbox isolatedAppRoot is a build-time /vercel path on Vercel", async () => {
    process.env.VERCEL = "1";
    let receivedStoragePath: string | undefined;
    const unwritableAppRoot = "/vercel/path0";
    const env = defineSandboxProvider({
      name: "local",
      environment: () => ({
        async onSessionEnd() {},
        async prepare(ctx) {
          receivedStoragePath = ctx.storagePath;
          return { templateId: "tmpl-1" };
        },
        async resume() {
          throw new Error("not used");
        },
        async start() {
          throw new Error("not used");
        },
      }),
    }).environment();

    const info = normalizeInlineSandbox(env, "ro-agent", "__root__", unwritableAppRoot);
    const manifest = await info.prepare();
    expect(manifest.entries).toHaveLength(1);
    expect(receivedStoragePath).toBeDefined();
    expect(receivedStoragePath).toContain(tmpdir());
    expect(receivedStoragePath).not.toContain("/vercel/path0");
  });
});
