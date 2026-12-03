import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  getDevelopmentEnvironmentFilePaths,
  loadDevelopmentEnvironmentFiles,
} from "#cli/dev/environment.js";
import {
  startInProcessHttpServer,
  type InProcessHttpServerHandle,
} from "#cli/dev/in-process-http.js";
import type { AgentInfoResult } from "#client/agent-info-types.js";
import { PollingQueueClient } from "#compiled/@vercel/queue/index.js";
import * as RunModule from "#compiled/run/index.js";
import {
  defaultDevelopmentExtensions,
  type DevelopmentExtensionSelection,
} from "#compiler/development-extensions.js";
import type { SessionAuthContext } from "#context/keys.js";
import { createSession, type EmbeddedSession } from "#embed/session.js";
import { watchAgent, type WatchAgentReloadEvent, type WatchedAgent } from "#embed/watch-agent.js";
import {
  finalizeInstrumentationProviders,
  registerInstrumentationProvider,
  seedInstrumentationProviders,
  shutdownInstrumentationProviders,
} from "#instrumentation/providers.js";
import { loadAuthoredModuleNamespace } from "#internal/authored-module-loader.js";
import { createLogger, logError } from "#internal/logging.js";
import { createDevelopmentNitroArtifactsConfig } from "#internal/nitro/host/artifacts-config.js";
import { DevelopmentServerState } from "#internal/nitro/host/dev-server-state.js";
import type {
  DevelopmentServer,
  DevelopmentServerHandle,
  DevelopmentServerOptions,
} from "#internal/nitro/host/types.js";
import { createAgentInfoPayload } from "#internal/nitro/routes/info.js";
import { createScheduleCollectionConsumer } from "#internal/nitro/routes/schedule-collection-consumer.js";
import {
  createEveScheduleQueueTrigger,
  hasVercelScheduleCollections,
} from "#internal/schedules/consumer-route.js";
import { DEVELOPMENT_WORKER_APP_ROOT_ENV } from "#internal/workflow/development-world-protocol.js";
import { EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH } from "#protocol/routes.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { installInProcessLocalDevCapability } from "#runtime/local-dev-capability.js";
import type { SessionHandle } from "#shared/session.js";
import { installWorkflowSandboxModule } from "#shared/workflow-sandbox.js";

const LOCAL_DEV_IDENTITY: SessionAuthContext = {
  attributes: {},
  authenticator: "local-dev",
  principalId: "local-dev",
  principalType: "local-dev",
};

const log = createLogger("cli.dev.in-process");

export interface InProcessDevHandle {
  readonly watched: WatchedAgent;
  readonly initialAgentInfo?: AgentInfoResult;
  readonly readAgentInfo: () => Promise<AgentInfoResult | undefined>;
  createSession(): Promise<SessionHandle>;
  close(): Promise<void>;
}

export interface InProcessDevelopmentServer extends DevelopmentServer {
  readonly initialAgentInfo?: AgentInfoResult;
  readAgentInfo(): Promise<AgentInfoResult | undefined>;
  createSession(): Promise<SessionHandle>;
}

export interface StartInProcessDevOptions {
  readonly appRoot: string;
  readonly agentRoot?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly instrumentation?: boolean;
  readonly interactiveClient?: boolean;
  readonly onReload?: (event: WatchAgentReloadEvent) => void;
  readonly onError?: (error: unknown, changedPath?: string) => void;
}

function patchEnv(updates: Readonly<Record<string, string>>): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(updates)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export async function startInProcessDev(
  options: StartInProcessDevOptions,
): Promise<InProcessDevHandle> {
  const restoreWorkflowSandbox = installWorkflowSandboxModule(RunModule);
  await loadDevelopmentEnvironmentFiles(options.appRoot);
  const agentRoot = options.agentRoot ?? join(options.appRoot, "agent");
  const restoreEnv = patchEnv({
    EVE_DEV: "1",
    [DEVELOPMENT_WORKER_APP_ROOT_ENV]: options.appRoot,
  });
  const restoreAll = () => {
    restoreWorkflowSandbox();
    restoreEnv();
  };

  let watched: WatchedAgent;
  let instrumentationLoaded = false;
  try {
    if (options.instrumentation === true) {
      instrumentationLoaded = true;
      await loadInProcessInstrumentation(options.appRoot, agentRoot, basename(options.appRoot));
    }
    watched = await watchAgent(agentRoot, {
      appRoot: options.appRoot,
      beforeReload: async () => {
        await loadDevelopmentEnvironmentFiles(options.appRoot);
      },
      developmentExtensions: options.developmentExtensions ?? defaultDevelopmentExtensions(),
      extraWatchPaths: getDevelopmentEnvironmentFilePaths(options.appRoot),
      onError: options.onError,
      onReload: options.onReload,
    });
  } catch (error) {
    if (instrumentationLoaded) {
      await shutdownInstrumentationProviders().catch(() => undefined);
    }
    restoreAll();
    throw error;
  }

  const restoreCapability = installInProcessLocalDevCapability({
    appRoot: options.appRoot,
    interactiveClient: options.interactiveClient ?? true,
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

  const readAgentInfo = async (): Promise<AgentInfoResult | undefined> => {
    const compiled = watched.agent.compiled;
    if (compiled === undefined) return undefined;
    try {
      return await createAgentInfoPayload({
        ...createDevelopmentNitroArtifactsConfig({ appRoot: options.appRoot }),
        inProcess: {
          getAgent: () => watched.agent,
          runtime: undefined as never,
        },
      });
    } catch {
      return undefined;
    }
  };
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
      if (instrumentationLoaded) {
        await shutdownInstrumentationProviders().catch(() => undefined);
      }
      restoreCapability();
      restoreAll();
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
  let restoreEnv: (() => void) | undefined;
  let stopSchedulePoller: (() => void) | undefined;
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

  const cleanup = async (): Promise<void> => {
    stopSchedulePoller?.();
    stopSchedulePoller = undefined;
    if (wroteServerState) {
      await serverState.remove().catch(() => undefined);
      wroteServerState = false;
    }
    await closePreboundServer().catch(() => undefined);
    await httpServer?.close().catch(() => undefined);
    await devHandle?.close().catch(() => undefined);
    restoreEnv?.();
    restoreEnv = undefined;
    httpServer = undefined;
    devHandle = undefined;
  };

  return {
    async start(): Promise<DevelopmentServerHandle> {
      const existing = await serverState.read();
      if (closed) throw new Error("In-process development server was closed during startup.");
      if (existing !== undefined) {
        let alive = false;
        try {
          process.kill(existing.pid, 0);
          const probe = await fetch(new URL(EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH, existing.url), {
            signal: AbortSignal.timeout(1_500),
          });
          if (probe.ok) {
            const body = (await probe.json()) as { readonly serverId?: unknown };
            alive = typeof body.serverId === "string" ? body.serverId === existing.id : true;
          }
        } catch {
          alive = false;
        }
        if (alive) {
          if (
            options.existing === "attach-if-unconfigured" &&
            options.port === undefined &&
            options.host === undefined
          ) {
            return { appRoot, kind: "existing", url: existing.url };
          }
          throw new Error(
            `A dev server is already running for this app at ${existing.url} (pid ${existing.pid}).`,
          );
        }
        await serverState.remove().catch(() => undefined);
      }

      const bindHost = options.host ?? "127.0.0.1";
      const requestedPort = options.port ?? 0;
      try {
        const preboundServer = createServer();
        await new Promise<void>((resolveListen, rejectListen) => {
          preboundServer.once("error", rejectListen);
          preboundServer.listen(requestedPort, bindHost, () => {
            preboundServer.off("error", rejectListen);
            resolveListen();
          });
        });
        activePreboundServer = preboundServer;
        if (closed) throw new Error("In-process development server was closed during startup.");

        const address = preboundServer.address();
        const boundPort = typeof address === "object" && address !== null ? address.port : 0;
        const urlHost = bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;
        const boundUrl = `http://${urlHost}:${boundPort}`;

        restoreEnv = patchEnv({
          EVE_DEV: "1",
          EVE_DEV_APP_ROOT: appRoot,
          EVE_DEV_CONTROL_URL: boundUrl,
          PORT: String(boundPort),
          WORKFLOW_LOCAL_BASE_URL: boundUrl,
        });

        let generation = 0;
        const dev = await startInProcessDev({
          appRoot,
          developmentExtensions: options.developmentExtensions,
          instrumentation: true,
          interactiveClient: options.interactiveClient ?? false,
          onError: (error, changedPath) => {
            logError(log, "in-process dev reload failed", error, { changedPath });
          },
          onReload: () => {
            generation += 1;
          },
        });
        devHandle = dev;
        if (closed) throw new Error("In-process development server was closed during startup.");

        const currentRevision = async () => `${await dev.watched.agent.revision()}:${generation}`;
        httpServer = await startInProcessHttpServer({
          agent: dev.watched.agent,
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
          readRevision: currentRevision,
          server: preboundServer,
          serverId,
        });
        activePreboundServer = undefined;
        if (closed) throw new Error("In-process development server was closed during startup.");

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
          const consumer = createScheduleCollectionConsumer({
            ...createDevelopmentNitroArtifactsConfig({ appRoot }),
            inProcess: {
              getAgent: () => dev.watched.agent,
              runtime: httpServer.runtime,
            },
          });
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
        return { appRoot, kind: "started", url: httpServer.url };
      } catch (error) {
        await cleanup();
        throw error;
      }
    },
    async close(): Promise<void> {
      closed = true;
      await cleanup();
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
      mod = (await loadAuthoredModuleNamespace(entryPath, { appRoot })) as Record<string, unknown>;
    }
    if (mod.default !== undefined) {
      await registerInstrumentationProvider({ agentName, slot, value: mod.default });
    }
  }
  finalizeInstrumentationProviders({ serviceName: agentName });
}
