import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { readdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { basename, join } from "node:path";

import {
  defaultDevelopmentExtensions,
  type DevelopmentExtensionSelection,
} from "#compiler/development-extensions.js";
import type { AgentInfoResult } from "#client/agent-info-types.js";
import {
  getDevelopmentEnvironmentFilePaths,
  loadDevelopmentEnvironmentFiles,
} from "#cli/dev/environment.js";
import {
  startInProcessHttpServer,
  type InProcessHttpServerHandle,
} from "#cli/dev/in-process-http.js";
import type { SessionAuthContext } from "#context/keys.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { sourcesOf } from "#discover/manifest.js";
import { importReloadableModule } from "#embed/import-ts-module.js";
import { createSession, type EmbeddedSession } from "#embed/session.js";
import { watchAgent, type WatchAgentReloadEvent, type WatchedAgent } from "#embed/watch-agent.js";
import {
  finalizeInstrumentationProviders,
  registerInstrumentationProvider,
  seedInstrumentationProviders,
  shutdownInstrumentationProviders,
} from "#instrumentation/providers.js";
import { EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH } from "#protocol/routes.js";
import { createLogger, logError } from "#internal/logging.js";
import { DevelopmentServerState } from "#internal/nitro/host/dev-server-state.js";
import type {
  DevelopmentServer,
  DevelopmentServerHandle,
  DevelopmentServerOptions,
} from "#internal/nitro/host/types.js";
import { DEVELOPMENT_WORKER_APP_ROOT_ENV } from "#internal/workflow/development-world-protocol.js";
import { PollingQueueClient } from "#compiled/@vercel/queue/index.js";
import * as RunModule from "#compiled/run/index.js";
import { createDevelopmentNitroArtifactsConfig } from "#internal/nitro/host/artifacts-config.js";
import { createScheduleCollectionConsumer } from "#internal/nitro/routes/schedule-collection-consumer.js";
import {
  createEveScheduleQueueTrigger,
  hasVercelScheduleCollections,
} from "#internal/schedules/consumer-route.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { installInProcessLocalDevCapability } from "#runtime/local-dev-capability.js";
import { installWorkflowSandboxModule } from "#shared/workflow-sandbox.js";
import type { SessionHandle } from "#shared/session.js";

const LOCAL_DEV_IDENTITY: SessionAuthContext = {
  attributes: {},
  authenticator: "local-dev",
  principalId: "local-dev",
  principalType: "local-dev",
};

export interface InProcessDevHandle {
  readonly watched: WatchedAgent;
  readonly initialAgentInfo?: AgentInfoResult;
  readonly readAgentInfo: () => Promise<AgentInfoResult | undefined>;
  createSession(): Promise<SessionHandle>;
  close(): Promise<void>;
}

export interface InProcessDevelopmentServer extends DevelopmentServer {
  readonly initialAgentInfo?: AgentInfoResult;
  readonly readAgentInfo: () => Promise<AgentInfoResult | undefined>;
  createSession(): Promise<SessionHandle>;
}

const log = createLogger("cli.in-process-dev");

export interface StartInProcessDevOptions {
  readonly appRoot: string;
  readonly agentRoot?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly instrumentation?: boolean;
  readonly interactiveClient?: boolean;
  readonly onReload?: (event: WatchAgentReloadEvent) => void;
  readonly onError?: (error: unknown, changedPath?: string) => void;
}

export async function startInProcessDev(
  options: StartInProcessDevOptions,
): Promise<InProcessDevHandle> {
  const restoreWorkflowSandbox = installWorkflowSandboxModule(RunModule);
  await loadDevelopmentEnvironmentFiles(options.appRoot);
  const agentRoot = options.agentRoot ?? join(options.appRoot, "agent");
  const previousEveDev = process.env.EVE_DEV;
  const previousWorkerAppRoot = process.env[DEVELOPMENT_WORKER_APP_ROOT_ENV];
  const restoreDevEnv = () => {
    restoreWorkflowSandbox();
    if (previousEveDev === undefined) {
      delete process.env.EVE_DEV;
    } else {
      process.env.EVE_DEV = previousEveDev;
    }
    if (previousWorkerAppRoot === undefined) {
      delete process.env[DEVELOPMENT_WORKER_APP_ROOT_ENV];
    } else {
      process.env[DEVELOPMENT_WORKER_APP_ROOT_ENV] = previousWorkerAppRoot;
    }
  };
  process.env.EVE_DEV = "1";
  process.env[DEVELOPMENT_WORKER_APP_ROOT_ENV] = options.appRoot;
  let watched: WatchedAgent;
  try {
    if (options.instrumentation === true) {
      await loadInProcessInstrumentation(options.appRoot, agentRoot, basename(options.appRoot));
    }
    watched = await watchAgent(agentRoot, {
      appRoot: options.appRoot,
      beforeReload: () => loadDevelopmentEnvironmentFiles(options.appRoot),
      developmentExtensions: options.developmentExtensions ?? defaultDevelopmentExtensions(),
      extraWatchPaths: getDevelopmentEnvironmentFilePaths(options.appRoot),
      onError: options.onError,
      onReload: options.onReload,
    });
  } catch (error) {
    if (options.instrumentation === true) {
      await shutdownInstrumentationProviders().catch(() => undefined);
    }
    restoreDevEnv();
    throw error;
  }
  const restoreCapability = installInProcessLocalDevCapability({
    appRoot: options.appRoot,
    interactiveClient: options.interactiveClient === true,
    withSuspendedSource: async (task) => {
      watched.pause();
      try {
        return await task();
      } finally {
        await watched.resume();
        await watched.reload();
      }
    },
  });
  const readAgentInfo = () => readInitialAgentInfo(options.appRoot, agentRoot, watched.agent);
  const initialAgentInfo = await readAgentInfo();
  const sessions = new Set<EmbeddedSession>();
  return {
    initialAgentInfo,
    readAgentInfo,
    watched,
    async createSession(): Promise<SessionHandle> {
      const session = await createSession(watched.agent, { identity: LOCAL_DEV_IDENTITY });
      sessions.add(session);
      return session;
    },
    async close(): Promise<void> {
      const open = [...sessions];
      sessions.clear();
      await Promise.allSettled(open.map((session) => session.end()));
      await watched.close();
      if (options.instrumentation === true) {
        await shutdownInstrumentationProviders().catch(() => undefined);
      }
      restoreCapability();
      restoreDevEnv();
    },
  };
}

export function createInProcessDevelopmentServer(
  appRoot: string,
  options: DevelopmentServerOptions & { readonly interactiveClient?: boolean } = {},
): InProcessDevelopmentServer {
  let devHandle: InProcessDevHandle | undefined;
  let httpServer: InProcessHttpServerHandle | undefined;
  let activePreboundServer: Server | undefined;
  let restoreBaseUrl: (() => void) | undefined;
  let wroteServerState = false;
  let closed = false;
  const serverState = new DevelopmentServerState({ appRoot });
  const serverId = randomUUID();
  const closePreboundServer = async (): Promise<void> => {
    const server = activePreboundServer;
    activePreboundServer = undefined;
    if (server === undefined) return;
    await new Promise<void>((resolveClose) => {
      server.closeAllConnections?.();
      server.close(() => resolveClose());
    });
  };

  return {
    async start(): Promise<DevelopmentServerHandle> {
      const existing = await serverState.read();
      if (closed) {
        throw new Error("In-process development server was closed during startup.");
      }
      if (existing !== undefined) {
        let alive = false;
        try {
          process.kill(existing.pid, 0);
          const probe = await fetch(new URL(EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH, existing.url), {
            signal: AbortSignal.timeout(1_500),
          });
          if (probe.ok) {
            const body = (await probe.json()) as { readonly serverId?: unknown };
            alive = body.serverId === existing.id;
          }
        } catch {
          alive = false;
        }
        if (alive) {
          if (options.existing === "attach-if-unconfigured") {
            return {
              appRoot,
              kind: "existing",
              url: existing.url,
            };
          }
          throw new Error(
            `A dev server is already running for this app at ${existing.url} (pid ${existing.pid}).`,
          );
        }
        await serverState.remove().catch(() => undefined);
      }
      try {
        const bindHost = options.host ?? "127.0.0.1";
        const bindPort = options.port ?? 0;
        const preboundServer = createServer();
        activePreboundServer = preboundServer;
        await new Promise<void>((resolveReady, rejectReady) => {
          preboundServer.once("error", rejectReady);
          preboundServer.listen(bindPort, bindHost, () => {
            preboundServer.off("error", rejectReady);
            resolveReady();
          });
        });
        if (closed) {
          throw new Error("In-process development server was closed during startup.");
        }
        const boundAddress = preboundServer.address();
        const boundPort =
          boundAddress !== null && typeof boundAddress === "object" ? boundAddress.port : bindPort;
        const controlHost = bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;
        const boundUrl = `http://${controlHost}:${boundPort}`;
        const previousBaseUrl = process.env.WORKFLOW_LOCAL_BASE_URL;
        const previousPort = process.env.PORT;
        const previousEveDev = process.env.EVE_DEV;
        const previousDevAppRoot = process.env.EVE_DEV_APP_ROOT;
        const previousDevControlUrl = process.env.EVE_DEV_CONTROL_URL;
        process.env.WORKFLOW_LOCAL_BASE_URL = boundUrl;
        process.env.PORT = String(boundPort);
        process.env.EVE_DEV = "1";
        process.env.EVE_DEV_APP_ROOT = appRoot;
        process.env.EVE_DEV_CONTROL_URL = boundUrl;
        let stopSchedulePoller: (() => void) | undefined;
        restoreBaseUrl = () => {
          stopSchedulePoller?.();
          if (previousBaseUrl === undefined) delete process.env.WORKFLOW_LOCAL_BASE_URL;
          else process.env.WORKFLOW_LOCAL_BASE_URL = previousBaseUrl;
          if (previousPort === undefined) delete process.env.PORT;
          else process.env.PORT = previousPort;
          if (previousEveDev === undefined) delete process.env.EVE_DEV;
          else process.env.EVE_DEV = previousEveDev;
          if (previousDevAppRoot === undefined) delete process.env.EVE_DEV_APP_ROOT;
          else process.env.EVE_DEV_APP_ROOT = previousDevAppRoot;
          if (previousDevControlUrl === undefined) delete process.env.EVE_DEV_CONTROL_URL;
          else process.env.EVE_DEV_CONTROL_URL = previousDevControlUrl;
        };
        let generation = 0;
        let dev: InProcessDevHandle;
        try {
          dev = await startInProcessDev({
            appRoot,
            developmentExtensions: options.developmentExtensions,
            instrumentation: true,
            interactiveClient: false,
            onError: (error, changedPath) => {
              logError(log, "in-process dev reload failed", error, { changedPath });
            },
            onReload: () => {
              generation += 1;
            },
          });
        } catch (error) {
          await new Promise<void>((resolveClose) => preboundServer.close(() => resolveClose()));
          restoreBaseUrl();
          restoreBaseUrl = undefined;
          throw error;
        }
        devHandle = dev;
        if (closed) {
          throw new Error("In-process development server was closed during startup.");
        }
        const currentRevision = async () => `${await dev.watched.agent.revision()}:${generation}`;
        httpServer = await startInProcessHttpServer({
          agent: dev.watched.agent,
          agentInfo: dev.initialAgentInfo,
          agentRoot: join(appRoot, "agent"),
          appRoot,
          getAgent: () => dev.watched.agent,
          host: bindHost,
          onReload: async () => {
            await dev.watched.reload();
            return await currentRevision();
          },
          onResume: async () => {
            await dev.watched.resume();
          },
          onSuspend: () => {
            dev.watched.pause();
          },
          port: boundPort,
          readAgentInfo: dev.readAgentInfo,
          readRevision: currentRevision,
          server: preboundServer,
          serverId,
          useCompiledChannels: true,
        });
        activePreboundServer = undefined;
        if (closed) {
          throw new Error("In-process development server was closed during startup.");
        }
        const queueBaseUrl = process.env.VERCEL_QUEUE_BASE_URL;
        const queueToken = process.env.VERCEL_QUEUE_TOKEN;
        if (queueBaseUrl && queueToken) {
          const endpoint = new URL(queueBaseUrl);
          const queue = new PollingQueueClient({
            deploymentId: null,
            region: "dev1",
            resolveBaseUrl: () => endpoint,
            token: queueToken,
          });
          const consumer = createScheduleCollectionConsumer(
            createDevelopmentNitroArtifactsConfig({ appRoot }),
            {
              getBundle: () => dev.watched.agent.compiled,
              runtime: httpServer.runtime,
            },
          );
          let closedPoller = false;
          let pollerTimer: ReturnType<typeof setTimeout> | undefined;
          const pollOnce = async () => {
            try {
              const bundle = dev.watched.agent.compiled;
              if (!closedPoller && bundle !== undefined) {
                const manifest = await loadCompiledManifest({
                  compiledArtifactsSource: bundle.compiledArtifactsSource,
                });
                if (hasVercelScheduleCollections(manifest)) {
                  const trigger = createEveScheduleQueueTrigger(manifest.config.name);
                  await queue.receive(
                    trigger.topic,
                    trigger.topic,
                    async (message, metadata) => {
                      if (closedPoller) throw new Error("Local schedule consumer is closing.");
                      await consumer.handler(message, metadata);
                    },
                    {
                      retry: (error, metadata) =>
                        consumer.retry(error, metadata) ??
                        (metadata.deliveryCount >= trigger.maxDeliveries
                          ? { acknowledge: true }
                          : { afterSeconds: trigger.retryAfterSeconds }),
                    },
                  );
                }
              }
            } catch {
            } finally {
              if (!closedPoller) {
                pollerTimer = setTimeout(() => void pollOnce(), 250);
                pollerTimer.unref?.();
              }
            }
          };
          void pollOnce();
          stopSchedulePoller = () => {
            closedPoller = true;
            if (pollerTimer !== undefined) clearTimeout(pollerTimer);
          };
        }
        await serverState.write({ id: serverId, pid: process.pid, url: httpServer.url });
        wroteServerState = true;
        return {
          appRoot,
          kind: "started",
          url: httpServer.url,
        };
      } catch (error) {
        if (wroteServerState) {
          await serverState.remove().catch(() => undefined);
          wroteServerState = false;
        }
        await closePreboundServer().catch(() => undefined);
        await httpServer?.close().catch(() => undefined);
        await devHandle?.close().catch(() => undefined);
        restoreBaseUrl?.();
        restoreBaseUrl = undefined;
        httpServer = undefined;
        devHandle = undefined;
        throw error;
      }
    },
    async close(): Promise<void> {
      closed = true;
      if (wroteServerState) {
        await serverState.remove().catch(() => undefined);
        wroteServerState = false;
      }
      await closePreboundServer().catch(() => undefined);
      await httpServer?.close();
      await devHandle?.close();
      restoreBaseUrl?.();
      restoreBaseUrl = undefined;
      httpServer = undefined;
      devHandle = undefined;
    },
    get initialAgentInfo() {
      return devHandle?.initialAgentInfo;
    },
    readAgentInfo: async () => await devHandle?.readAgentInfo(),
    async createSession(): Promise<SessionHandle> {
      if (devHandle === undefined || httpServer === undefined) {
        throw new Error("In-process development server is not running.");
      }
      return await createSession(devHandle.watched.agent, {
        identity: LOCAL_DEV_IDENTITY,
        runtime: httpServer.runtime,
      });
    },
  };
}

const INSTRUMENTATION_EXT = /\.(ts|mts|cts|js|mjs|cjs)$/;

async function loadInProcessInstrumentation(
  appRoot: string,
  agentRoot: string,
  agentName: string,
): Promise<void> {
  seedInstrumentationProviders();
  const dir = join(agentRoot, "instrumentation");
  let entries: string[] = [];
  try {
    entries = (await readdir(dir)).filter((name) => INSTRUMENTATION_EXT.test(name)).sort();
  } catch {
    entries = [];
  }
  for (const name of entries) {
    const entryPath = join(dir, name);
    const slot = name.replace(INSTRUMENTATION_EXT, "");
    let mod: Record<string, unknown>;
    try {
      mod = (await import(pathToFileURL(entryPath).href)) as Record<string, unknown>;
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code !== "ERR_MODULE_NOT_FOUND" && code !== "ERR_UNKNOWN_FILE_EXTENSION") throw error;
      mod = await importReloadableModule({ appRoot, cacheBust: `inst-${slot}`, entryPath });
    }
    if (mod.default !== undefined) {
      await registerInstrumentationProvider({ agentName, slot, value: mod.default });
    }
  }
  finalizeInstrumentationProviders({ serviceName: agentName });
}

async function readInitialAgentInfo(
  appRoot: string,
  agentRoot: string,
  agent: WatchedAgent["agent"],
): Promise<AgentInfoResult | undefined> {
  try {
    const entryPath = join(agentRoot, "agent.ts");
    let mod: {
      default?: {
        readonly description?: string;
        readonly model?: unknown;
        readonly name?: string;
        readonly reasoning?: AgentInfoResult["agent"]["model"]["reasoning"];
      };
    };
    try {
      mod = (await import(pathToFileURL(entryPath).href)) as typeof mod;
    } catch (error) {
      if ((error as { code?: unknown })?.code !== "ERR_MODULE_NOT_FOUND") throw error;
      mod = (await importReloadableModule({ appRoot, cacheBust: "info", entryPath })) as typeof mod;
    }
    const config = mod.default;
    const rawModel = config?.model;
    const modelId =
      typeof rawModel === "string"
        ? rawModel
        : typeof rawModel === "object" &&
            rawModel !== null &&
            "model" in rawModel &&
            typeof (rawModel as { model?: unknown }).model === "string"
          ? (rawModel as { model: string }).model
          : undefined;
    const agentConfigBinding = {
      backing: {
        externalDependencies: [] as readonly string[],
        kind: "filesystem" as const,
        sourcePath: entryPath,
      },
      logicalPath: "agent.ts",
      owner: { kind: "application" as const },
    };
    const model: AgentInfoResult["agent"]["model"] =
      modelId !== undefined
        ? {
            endpoint: { connected: false, kind: "gateway" },
            id: modelId,
            reasoning: config?.reasoning,
            routing: { kind: "gateway", target: modelId },
          }
        : {
            reasoning: config?.reasoning,
            routing: {
              kind: "dynamic",
              resolver: {
                binding: agentConfigBinding,
                logicalPath: "agent.ts",
                owner: { kind: "application" },
                slug: "model",
                sourceId: "agent.ts",
                sourceKind: "module",
              },
            },
          };
    const discovered = await discoverAgent({ agentRoot, appRoot }).catch(() => undefined);
    const schedules: AgentInfoResult["schedules"] =
      discovered === undefined
        ? []
        : await Promise.all(
            sourcesOf(discovered.manifest, "schedule").map(async (source) => {
              const name = source.logicalPath.replace(/^schedules\//, "").replace(/\.[^.]+$/, "");
              let def:
                | { readonly content?: string; readonly cron?: string; readonly timezone?: string }
                | undefined = source.sourceKind === "markdown" ? source.definition : undefined;
              if (source.sourceKind === "module") {
                try {
                  const full = join(agentRoot, source.logicalPath);
                  const loaded = (await import(pathToFileURL(full).href).catch(() =>
                    importReloadableModule({ appRoot, cacheBust: "info", entryPath: full }),
                  )) as { default?: { readonly cron?: string; readonly timezone?: string } };
                  def = loaded.default;
                } catch {
                  def = undefined;
                }
              }
              return {
                binding: {
                  backing: {
                    externalDependencies: [],
                    kind: "filesystem" as const,
                    sourcePath: join(agentRoot, source.logicalPath),
                  },
                  logicalPath: source.logicalPath,
                  owner: { kind: "application" as const },
                },
                cron: def?.cron ?? "",
                hasRun: source.sourceKind === "module",
                logicalPath: source.logicalPath,
                markdown: def?.content ?? "",
                name,
                owner: { kind: "application" as const },
                sourceId: source.sourceId,
                sourceKind: source.sourceKind,
                ...(def?.timezone !== undefined && { timezone: def.timezone }),
              };
            }),
          );
    return {
      agent: {
        agentRoot,
        appRoot,
        config: {
          binding: agentConfigBinding,
          logicalPath: "agent.ts",
          owner: { kind: "application" },
          sourceId: "agent.ts",
          sourceKind: "module",
        },
        description: config?.description ?? agent.description,
        model,
        name: config?.name ?? agent.name ?? "eve",
        nodeId: "root",
      },
      capabilities: { devRoutes: true },
      channels: { routes: [], shadowed: [] },
      composition: { disabled: [], shadowed: [] },
      connections: [],
      diagnostics: { discoveryErrors: 0, discoveryWarnings: 0 },
      hooks: [],
      instructions: { dynamic: [], static: [] },
      kernelEffects: [],
      kind: "eve-agent-info",
      memories: [],
      mode: "development",
      remoteAgents: { entries: [], total: 0 },
      sandbox: {
        binding: {
          backing: {
            externalDependencies: [],
            kind: "filesystem",
            sourcePath: join(agentRoot, "sandbox.ts"),
          },
          logicalPath: "sandbox.ts",
          owner: { feature: "host-sandbox", kind: "framework" },
        },
        logicalPath: "sandbox.ts",
        owner: { feature: "host-sandbox", kind: "framework" },
        provider: "host",
        revisionHash: "host",
        sourceId: "sandbox.ts",
        sourceKind: "module",
      },
      schedules,
      skills: { dynamic: [], static: [] },
      subagents: { local: [], total: 0 },
      tools: { dynamic: [], static: [] },
      version: 5,
      workspace: { resourceRoot: null, rootEntries: [] },
    };
  } catch {
    return undefined;
  }
}
