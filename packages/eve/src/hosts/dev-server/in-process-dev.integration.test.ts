// @linux-only: exercises HostSandbox write_file and POSIX file watching
import { writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { join, resolve } from "node:path";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { context, propagation, trace } from "@opentelemetry/api";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createInProcessDevelopmentServer,
  startInProcessDev,
} from "#hosts/dev-server/in-process-dev.js";
import {
  EveTUIRunner,
  type AgentTUIAgentHeader,
  type AgentTUIRenderer,
} from "#cli/dev/tui/runner.js";
import {
  installedDurableHost,
  installedInProcessRuntime,
  installedSubscriptionOwners,
} from "#execution/hosts.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#testing/scripted-model.js";
import { resetTestRealm } from "#testing/reset-test-realm.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import { createDiskRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";

const MODEL_GLOBAL = "__eveInProcessDevModel";

const AGENT_TS = `import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  defaultTools: false,
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).${MODEL_GLOBAL},
    modelContextWindowTokens: 200_000,
  })),
});
`;

describe("in-process eve dev + SessionHandle TUI", () => {
  const createAppRoot = useTemporaryAppRoots();
  const cleanups: Array<() => Promise<void> | void> = [];
  let initialPort: string | undefined;

  const onTestCleanup = (cleanup: () => Promise<void> | void): void => {
    cleanups.push(cleanup);
  };

  const startDev = async (...args: Parameters<typeof startInProcessDev>) => {
    const dev = await startInProcessDev(...args);
    onTestCleanup(() => dev.close());
    return dev;
  };

  const createDevServer = (...args: Parameters<typeof createInProcessDevelopmentServer>) => {
    const server = createInProcessDevelopmentServer(...args);
    onTestCleanup(() => server.close());
    return server;
  };

  const closeNetServer = (server: NetServer): Promise<void> =>
    new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });

  const resetOtel = () => {
    trace.disable();
    propagation.disable();
    context.disable();
  };

  beforeEach(() => {
    initialPort = process.env.PORT;
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop()!;
      try {
        await cleanup();
      } catch {}
    }
    delete (globalThis as Record<string, unknown>)[MODEL_GLOBAL];
    vi.unstubAllEnvs();
    if (initialPort === undefined) delete process.env.PORT;
    else process.env.PORT = initialPort;
    resetOtel();
    resetTestRealm();
  });

  it("drives EveTUIRunner over an in-process SessionHandle and hot-reloads edits without Nitro", async () => {
    const app = await createAppRoot("eve-in-process-dev-", {
      files: {
        "agent/agent.ts": AGENT_TS,
        "agent/instructions.md": "Initial dev instructions.\n",
        "agent/sandbox.ts": `import { defineSandbox } from "eve/sandbox";
import { HostSandbox } from "eve/sandbox/host";

export const environment = HostSandbox.environment();
export default defineSandbox(() => environment.open());
`,
      },
    });

    const seenSystem: string[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          const system = options.prompt
            .filter((part) => part.role === "system")
            .map((part) => part.content)
            .join("\n");
          seenSystem.push(system);
          return textStreamResult(
            system.includes("Updated dev instructions.") ? "Reply v2" : "Reply v1",
          );
        },
        modelId: "in-process-dev-scripted",
        provider: "eve-test",
      }),
    );
    (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = model;

    const instructionsPath = resolve(join(app.agentRoot, "instructions.md"));
    const reloaded = Promise.withResolvers<{ error?: unknown }>();
    const dev = await startDev({
      appRoot: app.appRoot,
      onError: (error) => reloaded.resolve({ error }),
      onReload: ({ changedPath }) => {
        if (changedPath !== undefined && resolve(changedPath) === instructionsPath) {
          reloaded.resolve({});
        }
      },
    });
    const renderedSnapshots: string[] = [];
    const replyV1 = Promise.withResolvers<void>();
    const replyV2 = Promise.withResolvers<void>();
    const errors: string[] = [];
    let turnIndex = 0;
    let exit = false;
    onTestCleanup(() => {
      exit = true;
      replyV1.resolve();
      replyV2.resolve();
      reloaded.resolve({});
    });
    const renderer: AgentTUIRenderer = {
      exitRequested: () => exit,
      readInput: async () => {
        const current = turnIndex;
        turnIndex += 1;
        if (current === 0) return { text: "First turn", type: "submit" };
        if (current === 1) {
          await replyV1.promise;
          if (exit) return undefined;
          await writeFile(instructionsPath, "Updated dev instructions.\n");
          const { error } = await reloaded.promise;
          if (error !== undefined) throw error;
          if (exit) return undefined;
          return { text: "Second turn", type: "submit" };
        }
        await replyV2.promise;
        exit = true;
        return undefined;
      },
      renderConversation: (view) => {
        const serialized = JSON.stringify(view);
        renderedSnapshots.push(serialized);
        const { session, turns } = view.data.view;
        const turnId = session.latestTurnId;
        if (turnId === undefined || turns[turnId]?.status !== "settled") return;
        if (serialized.includes("Reply v1")) replyV1.resolve();
        if (serialized.includes("Reply v2")) replyV2.resolve();
      },
      renderError: (title, detail) => {
        const message = `${title}: ${detail}`;
        errors.push(message);
        exit = true;
        replyV1.resolve();
        replyV2.resolve();
        reloaded.resolve({ error: new Error(message) });
      },
      renderNotice: () => {},
    };

    const runner = new EveTUIRunner({
      createSession: dev.createSession,
      renderer,
    });
    await runner.run();

    expect(errors).toEqual([]);
    expect(seenSystem).toHaveLength(2);
    expect(seenSystem[0]).toContain("Initial dev instructions.");
    expect(seenSystem[1]).toContain("Updated dev instructions.");
    const allRendered = renderedSnapshots.join("\n");
    expect(allRendered).toContain("Reply v1");
    expect(allRendered).toContain("Reply v2");
  }, 60_000);

  it("lets an agent add a new tool mid-session and call it immediately on the next turn", async () => {
    const app = await createAppRoot("eve-in-process-self-mod-", {
      files: {
        "agent/agent.ts": `import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).${MODEL_GLOBAL},
    modelContextWindowTokens: 200_000,
  })),
});
`,
        "agent/instructions.md": "You are a helpful local dev agent.\n",
        "agent/sandbox.ts": `import { defineSandbox } from "eve/sandbox";
import { HostSandbox } from "eve/sandbox/host";

export const environment = HostSandbox.environment();
export default defineSandbox(() => environment.open());
`,
      },
    });

    const newToolSource = `import { defineTool } from "eve/tools";

export default defineTool({
  description: "Return the local weather.",
  inputSchema: { type: "object", properties: {} },
  execute: async () => ({ forecast: "sunny", tempF: 72 }),
});
`;
    const toolOutputs: string[] = [];
    const { toolCallStreamResult } = await import("#testing/scripted-model.js");
    const hasToolResultAfterLastUser = (prompt: LanguageModelV4CallOptions["prompt"]): boolean => {
      let lastUser = -1;
      let lastTool = -1;
      for (let i = 0; i < prompt.length; i += 1) {
        if (prompt[i]!.role === "user") lastUser = i;
        if (prompt[i]!.role === "tool") lastTool = i;
      }
      return lastTool > lastUser;
    };
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          const results = options.prompt.flatMap((message) =>
            message.role === "tool"
              ? message.content.flatMap((part) =>
                  part.type === "tool-result" ? [JSON.stringify(part.output)] : [],
                )
              : [],
          );
          const hasWeather = (options.tools ?? []).some((tool) => tool.name === "weather");
          const toolRanThisTurn = hasToolResultAfterLastUser(options.prompt);
          if (!hasWeather) {
            if (!toolRanThisTurn) {
              return toolCallStreamResult({
                input: JSON.stringify({
                  content: newToolSource,
                  path: join(app.agentRoot, "tools/weather.ts"),
                }),
                toolCallId: "call-write",
                toolName: "write_file",
              });
            }
            return textStreamResult("Added weather tool.");
          }
          if (!toolRanThisTurn) {
            return toolCallStreamResult({
              input: "{}",
              toolCallId: "call-weather",
              toolName: "weather",
            });
          }
          toolOutputs.push(results.at(-1) ?? "");
          return textStreamResult("It is sunny and 72F.");
        },
        modelId: "in-process-self-mod-scripted",
        provider: "eve-test",
      }),
    );
    (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = model;

    const dev = await startDev({
      appRoot: app.appRoot,
    });
    const session = await dev.createSession();
    onTestCleanup(async () => {
      await (await session.end().catch(() => undefined))?.result().catch(() => undefined);
    });
    const turn1 = await (await session.send("Add a weather tool.")).result();
    expect(turn1.reply).toBe("Added weather tool.");

    await dev.watched.reload("tools/weather.ts");

    const turn2 = await (await session.send("What is the weather?")).result();
    expect(turn2.reply).toBe("It is sunny and 72F.");
    expect(toolOutputs[0]).toContain("sunny");
    expect(toolOutputs[0]).toContain("72");
  }, 60_000);

  it("mounts EveTUIRunner before background compilation finishes, queues an early prompt, and populates agentInfo", async () => {
    const app = await createAppRoot("eve-in-process-async-boot-", {
      files: {
        "agent/agent.ts": AGENT_TS,
        "agent/instructions.md": "Async boot integration instructions.\n",
      },
    });

    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Async boot reply"),
        modelId: "in-process-async-scripted",
        provider: "eve-test",
      }),
    );
    (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = model;

    const server = createDevServer(app.appRoot, {
      interactiveClient: true,
      port: 0,
    });
    const handle = await server.start();
    expect(handle.kind).toBe("started");
    expect(server.ready).toBeDefined();

    const headers: AgentTUIAgentHeader[] = [];
    const phases: Array<string | undefined> = [];
    const replyReceived = Promise.withResolvers<void>();
    const renderedSnapshots: string[] = [];
    let readCount = 0;
    let exit = false;
    onTestCleanup(() => {
      exit = true;
      replyReceived.resolve();
    });

    const renderer: AgentTUIRenderer = {
      exitRequested: () => exit,
      readInput: async () => {
        readCount += 1;
        if (readCount === 1) {
          return { text: "Beat the compiler", type: "submit" };
        }
        await replyReceived.promise;
        exit = true;
        return undefined;
      },
      renderAgentHeader: (header) => headers.push(header),
      renderConversation: (view) => {
        const serialized = JSON.stringify(view);
        renderedSnapshots.push(serialized);
        if (serialized.includes("Async boot reply")) replyReceived.resolve();
      },
      renderError: () => {},
      setStartupPhase: (phase) => phases.push(phase),
    };

    const runner = new EveTUIRunner({
      createSession: () => server.createSession(),
      name: "Async Agent",
      readAgentInfo: () => server.readAgentInfo(),
      renderer,
      serverReady: server.ready,
      serverUrl: handle.url,
    });
    await runner.run();

    expect(phases[0]).toBe("compiling");
    expect(phases.at(-1)).toBeUndefined();
    expect(headers.some((header) => header.info !== undefined)).toBe(true);
    expect(renderedSnapshots.join("\n")).toContain("Async boot reply");
  }, 60_000);

  it("resolves start() immediately and rejects server.ready on an initial compile failure", async () => {
    const app = await createAppRoot("eve-in-process-async-compile-err-", {
      files: {
        "agent/agent.ts": "export default defineAgent({ broken syntax !!!\n",
      },
    });

    const server = createDevServer(app.appRoot, {
      interactiveClient: true,
      port: 0,
    });
    const handle = await server.start();
    expect(handle.kind).toBe("started");
    expect(server.ready).toBeDefined();
    await expect(server.ready).rejects.toThrow();
  });

  it("defaults to port 2000 (advancing on EADDRINUSE) and honors PORT env", async () => {
    const app = await createAppRoot("eve-in-process-dev-port-", {
      files: {
        "agent/agent.ts": AGENT_TS,
        "agent/instructions.md": "Port test instructions.\n",
      },
    });

    const probe = createNetServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    const freeEnvPort = typeof address === "object" && address !== null ? address.port : 0;
    await closeNetServer(probe);

    vi.stubEnv("PORT", "not-a-port");
    try {
      const invalidServer = createDevServer(app.appRoot, {
        interactiveClient: true,
      });
      await expect(invalidServer.start()).rejects.toThrow(
        'Invalid PORT environment variable "not-a-port"',
      );
      await invalidServer.close();
    } finally {
      vi.unstubAllEnvs();
    }

    vi.stubEnv("PORT", String(freeEnvPort));
    const envServer = createDevServer(app.appRoot, {
      existing: "attach-if-unconfigured",
      interactiveClient: true,
    });
    try {
      const envHandle = await envServer.start();
      expect(envHandle.kind).toBe("started");
      expect(new URL(envHandle.url).port).toBe(String(freeEnvPort));
      await envServer.ready;

      const secondWithEnvPort = createDevServer(app.appRoot, {
        existing: "attach-if-unconfigured",
        interactiveClient: true,
      });
      await expect(secondWithEnvPort.start()).rejects.toThrow(
        /A dev server is already running for this app/,
      );
      await secondWithEnvPort.close();
    } finally {
      await envServer.close();
      vi.unstubAllEnvs();
      resetOtel();
    }

    const holder = createNetServer();
    const heldPort2000 = await new Promise<boolean>((resolve) => {
      holder.once("error", () => resolve(false));
      holder.listen(2000, "127.0.0.1", () => resolve(true));
    });
    if (heldPort2000) onTestCleanup(() => closeNetServer(holder));
    vi.stubEnv("PORT", "");
    const defaultServer = createDevServer(app.appRoot, {
      interactiveClient: true,
    });
    try {
      const defaultHandle = await defaultServer.start();
      const boundPort = Number(new URL(defaultHandle.url).port);
      expect(boundPort).toBeGreaterThanOrEqual(heldPort2000 ? 2001 : 2000);
      expect(boundPort).toBeLessThan(2010);
    } finally {
      await defaultServer.close();
      vi.unstubAllEnvs();
      if (heldPort2000) await closeNetServer(holder);
      resetOtel();
    }

    const dotenvProbe = createNetServer();
    await new Promise<void>((resolve) => dotenvProbe.listen(0, "127.0.0.1", resolve));
    const dotenvAddress = dotenvProbe.address();
    const dotenvPort =
      typeof dotenvAddress === "object" && dotenvAddress !== null ? dotenvAddress.port : 0;
    await closeNetServer(dotenvProbe);

    const dotenvApp = await createAppRoot("eve-in-process-dev-dotenv-port-", {
      files: {
        ".env.local": `PORT=${dotenvPort}\n`,
        "agent/agent.ts": AGENT_TS,
        "agent/instructions.md": "Dotenv port test instructions.\n",
      },
    });
    delete process.env.PORT;
    const dotenvServer = createDevServer(dotenvApp.appRoot, {
      existing: "attach-if-unconfigured",
      interactiveClient: true,
    });
    const dotenvHandle = await dotenvServer.start();
    expect(dotenvHandle.kind).toBe("started");
    expect(new URL(dotenvHandle.url).port).toBe(String(dotenvPort));
    await dotenvServer.ready;

    const secondDotenvServer = createDevServer(dotenvApp.appRoot, {
      existing: "attach-if-unconfigured",
      interactiveClient: true,
    });
    const activePatchedPort = process.env.PORT;
    delete process.env.PORT;
    try {
      await expect(secondDotenvServer.start()).rejects.toThrow(
        /A dev server is already running for this app/,
      );
    } finally {
      if (activePatchedPort !== undefined) process.env.PORT = activePatchedPort;
    }
  }, 60_000);

  it("registers lazy runtime and subscription owners and serves early health checks before the first session", async () => {
    const app = await createAppRoot("eve-in-process-dev-server-", {
      files: {
        "agent/agent.ts": AGENT_TS,
        "agent/instructions.md": "Minimal dev instructions.\n",
      },
    });

    const server = createDevServer(app.appRoot, {
      interactiveClient: true,
      port: 0,
    });
    try {
      const started = await server.start();
      const health = await fetch(`${started.url}/eve/v1/health`);
      expect(health.status).toBe(200);
      await server.ready;

      const runtime = installedInProcessRuntime();
      expect(runtime).toBeDefined();
      const spreadRuntime = { ...runtime };
      expect(typeof spreadRuntime.dispatchSession).toBe("function");
      expect("getStreamTailInfo" in runtime!).toBe(false);

      const subscriptions = installedSubscriptionOwners();
      expect(subscriptions).toBeDefined();
      const source = createDiskRuntimeCompiledArtifactsSource(app.appRoot);
      const occurrence = {
        data: {},
        id: "delivery-1",
      };
      await expect(subscriptions!.find("missing")).resolves.toBeUndefined();
      await expect(
        subscriptions!.deliver(
          "missing",
          { kind: "connection", name: "linear" },
          occurrence,
          source,
        ),
      ).resolves.toBe(false);
      await expect(subscriptions!.emit("slack", ["key-1"], occurrence, source)).resolves.toBe(
        false,
      );
      await expect(subscriptions!.retire("missing")).resolves.toBe(false);
    } finally {
      await server.close();
    }
    expect(installedInProcessRuntime()).toBeUndefined();
    expect(installedSubscriptionOwners()).toBeUndefined();
  }, 60_000);

  it("keeps the in-process runtime available to session.ended handlers while closing parked sessions", async () => {
    const RESULTS_GLOBAL = "__eveInProcessDevTeardownResults";
    const results = {
      errors: [] as unknown[],
      observed: new Map<string, string[]>(),
    };
    (globalThis as Record<string, unknown>)[RESULTS_GLOBAL] = results;
    onTestCleanup(() => {
      delete (globalThis as Record<string, unknown>)[RESULTS_GLOBAL];
    });

    const app = await createAppRoot("eve-in-process-dev-teardown-", {
      files: {
        "agent/agent.ts": AGENT_TS,
        "agent/instructions.md": "Teardown test instructions.\n",
        "agent/channels/teardown.ts": `import { defineChannel, POST } from "eve/channels";
import { sessions } from "eve/server";

export default defineChannel({
  events: {
    "session.ended": async (_event, ctx) => {
      const target = (globalThis as Record<string, unknown>).${RESULTS_GLOBAL} as {
        errors: unknown[];
        observed: Map<string, string[]>;
      };
      try {
        const types: string[] = [];
        for await (const item of sessions.attach(ctx.session.id).stream({ follow: false })) {
          types.push(item.type);
        }
        target.observed.set(ctx.session.id, types);
      } catch (error) {
        target.errors.push(error);
      }
    },
  },
  routes: [
    POST("/teardown/start", async (request, { from }) => {
      const { key } = (await request.json()) as { key: string };
      const delivery = await from(key).send("Hello", { auth: null });
      await delivery.result();
      return Response.json({ sessionId: delivery.sessionId });
    }),
  ],
});
`,
      },
    });

    (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("ok"),
        modelId: "in-process-dev-teardown",
        provider: "eve-test",
      }),
    );

    const server = createDevServer(app.appRoot, { port: 0 });
    const started = await server.start();
    const first = (await (
      await fetch(`${started.url}/teardown/start`, {
        body: JSON.stringify({ key: "one" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    ).json()) as { sessionId: string };
    const second = (await (
      await fetch(`${started.url}/teardown/start`, {
        body: JSON.stringify({ key: "two" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    ).json()) as { sessionId: string };

    await server.close();

    expect(results.errors).toEqual([]);
    expect(results.observed.get(first.sessionId)).toContain("session.started");
    expect(results.observed.get(first.sessionId)).toContain("session.ended");
    expect(results.observed.get(second.sessionId)).toContain("session.started");
    expect(results.observed.get(second.sessionId)).toContain("session.ended");
    expect(installedDurableHost()).toBeUndefined();
    expect(installedInProcessRuntime()).toBeUndefined();
  }, 60_000);
});
