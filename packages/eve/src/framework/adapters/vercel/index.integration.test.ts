import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("#shared/resolve-eve-binary.js", () => ({
  resolveEveBinaryPath: (root: string) => join(root, "node_modules", "eve", "bin", "eve.js"),
}));

import { withEve } from "./index.js";

async function createWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "eve-vercel-config-"));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ dependencies: { eve: "*" }, packageManager: "pnpm@10.0.0", private: true }),
  );
  await Promise.all([
    mkdir(join(root, "agents", "support", "agent"), { recursive: true }),
    mkdir(join(root, "agents", "research", "agent"), { recursive: true }),
  ]);
  return root;
}

describe("withEve", () => {
  it("composes workspace agents with authored Vercel services and routes", async () => {
    const root = await createWorkspace();
    const config = await withEve(
      {
        crons: [{ path: "/api/dispatch", schedule: "* * * * *" }],
        routes: [
          { destination: { service: "web", type: "service" }, src: "^/api/(.*)$" },
          { handle: "filesystem" },
        ],
        services: { web: { framework: "nextjs", root: "apps/web" } },
      },
      { root },
    );

    expect(config.crons).toEqual([{ path: "/api/dispatch", schedule: "* * * * *" }]);
    expect(config.routes).toEqual([
      { destination: { service: "web", type: "service" }, src: "^/api/(.*)$" },
      {
        destination: { service: "eve-research", type: "service" },
        src: "^/eve/research/v1/(.*)$",
      },
      {
        destination: { service: "eve-research", type: "service" },
        src: "^/eve/research/?$",
      },
      {
        destination: { service: "eve-support", type: "service" },
        src: "^/eve/support/v1/(.*)$",
      },
      {
        destination: { service: "eve-support", type: "service" },
        src: "^/eve/support/?$",
      },
      { handle: "filesystem" },
    ]);
    expect(config.services.web).toEqual({ framework: "nextjs", root: "apps/web" });
    expect(config.services["eve-support"]).toEqual({
      buildCommand:
        "cd '../../../agents/support' && export EVE_INTERNAL_BUILD_OUTPUT_DIRECTORY='../../.eve/vercel-services/eve-support/.vercel/output' && export EVE_INTERNAL_HOST_BUILD_OUTPUT_DIRECTORY='../../.vercel/output' && export EVE_PUBLIC_ROUTE_PREFIX='/eve/support' && export EVE_INTERNAL_AGENT_WORKSPACE_MEMBER=1 && node 'node_modules/eve/bin/eve.js' build",
      devCommand:
        "cd '../../../agents/support' && export EVE_PUBLIC_ROUTE_PREFIX='/eve/support' && export EVE_INTERNAL_AGENT_WORKSPACE_MEMBER=1 && node 'node_modules/eve/bin/eve.js' dev --no-ui",
      framework: "eve",
      outputDirectory: ".vercel/output",
      root: ".eve/vercel-services/eve-support",
      routes: [
        {
          src: "^/eve/support/?$",
          transforms: [{ args: "/", op: "set", type: "request.path" }],
        },
        {
          src: "^/eve/support/v1/(.*)$",
          transforms: [{ args: "/eve/v1/$1", op: "set", type: "request.path" }],
        },
      ],
    });
    await expect(
      access(join(root, ".eve", "vercel-services", "eve-support")),
    ).resolves.toBeUndefined();
  });

  it("writes the multi-agent summary index Vercel uploads for the dashboard", async () => {
    const root = await createWorkspace();

    await withEve({ services: { web: { framework: "nextjs", root: "apps/web" } } }, { root });

    const summary = JSON.parse(await readFile(join(root, ".eve", "agent-summary.json"), "utf8"));
    expect(summary).toMatchObject({
      agents: [
        {
          name: "research",
          routePrefix: "/eve/research",
          summaryPath: "agents/research/.eve/agent-summary.json",
        },
        {
          name: "support",
          routePrefix: "/eve/support",
          summaryPath: "agents/support/.eve/agent-summary.json",
        },
      ],
      kind: "vercel-eve-multi-agent-summary",
      schemaVersion: 1,
    });
  });

  it("discovers the workspace when Vercel evaluates config from .vercel", async () => {
    const root = await createWorkspace();
    const configDirectory = join(root, ".vercel");
    await mkdir(configDirectory);
    const originalCwd = process.cwd();
    process.chdir(configDirectory);
    try {
      const config = await withEve({});
      expect(config.services["eve-support"]).toBeDefined();
    } finally {
      process.chdir(originalCwd);
    }
  });

  it("does not modify the root Build Output", async () => {
    const root = await createWorkspace();
    const marker = join(root, ".vercel", "output", "services", "web", "config.json");
    await mkdir(join(marker, ".."), { recursive: true });
    await writeFile(marker, "web output");

    await withEve({}, { root });

    await expect(access(marker)).resolves.toBeUndefined();
  });

  it("rejects authored service keys owned by generated agents", async () => {
    const root = await createWorkspace();

    await expect(
      withEve({ services: { "eve-support": { framework: "nextjs" } } }, { root }),
    ).rejects.toThrow(
      'Vercel service key "eve-support" conflicts with the service generated for eve agent "support". Remove or rename the authored service; withEve owns this key.',
    );
  });

  it("rejects authored eve services when composing a standalone agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "eve-vercel-config-standalone-conflict-"));
    await writeFile(join(root, "package.json"), JSON.stringify({ dependencies: { eve: "*" } }));
    await mkdir(join(root, "agent"), { recursive: true });

    await expect(withEve({ services: { legacy: { framework: "eve" } } }, { root })).rejects.toThrow(
      'Vercel service key "eve" conflicts with the service generated for eve agent "the default agent". Remove or rename the authored service; withEve owns this key.',
    );
  });

  it("rejects authored routes owned by generated agents", async () => {
    const root = await createWorkspace();

    await expect(
      withEve({ routes: [{ src: "^/eve/support/v1/(.*)$" }] }, { root }),
    ).rejects.toThrow(
      'Vercel route "^/eve/support/v1/(.*)$" conflicts with the route generated for eve agent "support". Remove the authored route; withEve adds it automatically.',
    );
  });

  it("rejects authored routes owned by generated agent home pages", async () => {
    const root = await createWorkspace();

    await expect(withEve({ routes: [{ src: "^/eve/support/?$" }] }, { root })).rejects.toThrow(
      'Vercel route "^/eve/support/?$" conflicts with the route generated for eve agent "support". Remove the authored route; withEve adds it automatically.',
    );
  });

  it("rejects duplicate names in a service array", async () => {
    const root = await createWorkspace();

    await expect(
      withEve(
        {
          services: [
            { framework: "nextjs", name: "web", root: "apps/first" },
            { framework: "nuxtjs", name: "web", root: "apps/second" },
          ],
        },
        { root },
      ),
    ).rejects.toThrow('Duplicate Vercel service name "web".');
  });

  it("rejects obsolete service fields", async () => {
    const root = await createWorkspace();

    await expect(withEve({ experimentalServicesV2: {} }, { root })).rejects.toThrow(
      "withEve cannot compose experimentalServices or experimentalServicesV2. Remove the obsolete field and define authored services under services.",
    );
  });

  it("requires at least one workspace agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "eve-vercel-config-empty-workspace-"));
    await writeFile(join(root, "package.json"), JSON.stringify({ dependencies: { eve: "*" } }));
    await mkdir(join(root, "agents"));

    await expect(withEve({}, { root })).rejects.toThrow(
      `withEve found no workspace agents under ${join(root, "agents")}. Add an agent or remove withEve from vercel.ts.`,
    );
  });

  it("composes a standalone agent at the unprefixed protocol route", async () => {
    const root = await mkdtemp(join(tmpdir(), "eve-vercel-config-standalone-"));
    await writeFile(join(root, "package.json"), JSON.stringify({ dependencies: { eve: "*" } }));
    await mkdir(join(root, "agent"), { recursive: true });

    const config = await withEve({}, { root });

    expect(config.routes).toEqual([
      { destination: { service: "eve", type: "service" }, src: "^/eve/v1/(.*)$" },
    ]);
    expect(config.services.eve).toEqual({
      buildCommand:
        "cd '../../..' && export EVE_INTERNAL_BUILD_OUTPUT_DIRECTORY='.eve/vercel-services/eve/.vercel/output' && export EVE_INTERNAL_HOST_BUILD_OUTPUT_DIRECTORY='.vercel/output' && node 'node_modules/eve/bin/eve.js' build",
      devCommand: "cd '../../..' && node 'node_modules/eve/bin/eve.js' dev --no-ui",
      framework: "eve",
      outputDirectory: ".vercel/output",
      root: ".eve/vercel-services/eve",
      routes: [
        {
          src: "^/eve/v1/(.*)$",
          transforms: [{ args: "/eve/v1/$1", op: "set", type: "request.path" }],
        },
      ],
    });
  });

  it("merges options.service onto a standalone generated eve service while leaving peer services untouched", async () => {
    const root = await mkdtemp(join(tmpdir(), "eve-vercel-config-standalone-service-"));
    await writeFile(join(root, "package.json"), JSON.stringify({ dependencies: { eve: "*" } }));
    await mkdir(join(root, "agent"), { recursive: true });
    const backendBinding = [
      { env: "BACKEND_URL", format: "url", service: "api", type: "service" },
    ] as const;

    const config = await withEve(
      {
        routes: [{ destination: { service: "web", type: "service" }, src: "^(.*)$" }],
        services: {
          api: { entrypoint: "main:app", root: "apps/api" },
          web: { bindings: backendBinding, framework: "nextjs", root: "apps/web" },
        },
      },
      {
        root,
        service: {
          bindings: backendBinding,
          maxDuration: 60,
          memory: 2048,
        },
      },
    );

    expect(config.services.web).toEqual({
      bindings: backendBinding,
      framework: "nextjs",
      root: "apps/web",
    });
    expect(config.services.api).toEqual({
      entrypoint: "main:app",
      root: "apps/api",
    });
    expect(config.services.eve).toMatchObject({
      bindings: backendBinding,
      framework: "eve",
      maxDuration: 60,
      memory: 2048,
      outputDirectory: ".vercel/output",
      root: ".eve/vercel-services/eve",
    });
  });

  it("customizes multi-agent services via an options.service callback", async () => {
    const root = await createWorkspace();
    const backendBinding = [
      { env: "BACKEND_URL", format: "url", service: "api", type: "service" },
    ] as const;

    const config = await withEve(
      {
        services: {
          api: { entrypoint: "main:app", root: "apps/api" },
          web: { framework: "nextjs", root: "apps/web" },
        },
      },
      {
        root,
        service: ({ name, serviceName }) => {
          if (name === "support") {
            return { bindings: backendBinding, memory: 2048, xService: serviceName };
          }
          return undefined;
        },
      },
    );

    expect(config.services.web).toEqual({ framework: "nextjs", root: "apps/web" });
    expect(config.services.api).toEqual({ entrypoint: "main:app", root: "apps/api" });
    expect(config.services["eve-support"]).toMatchObject({
      bindings: backendBinding,
      framework: "eve",
      memory: 2048,
      xService: "eve-support",
    });
    expect(config.services["eve-research"]).not.toHaveProperty("bindings");
    expect(config.services["eve-research"]).not.toHaveProperty("memory");
  });

  it("rejects withEve-owned fields in options.service before writing service directories", async () => {
    const root = await createWorkspace();

    await expect(
      withEve(
        { services: { web: { framework: "nextjs", root: "apps/web" } } },
        {
          root,
          service: { framework: "nextjs" } as never,
        },
      ),
    ).rejects.toThrow(
      'withEve options.service cannot set "framework" on generated eve service "eve-research"; withEve owns this field.',
    );

    await expect(access(join(root, ".eve", "vercel-services"))).rejects.toThrow();
    await expect(access(join(root, ".eve", "agent-summary.json"))).rejects.toThrow();
  });
});
