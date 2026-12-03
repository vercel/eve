import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  getDevelopmentEnvironmentFilePaths,
  loadDevelopmentEnvironmentFiles,
} from "#cli/dev/environment.js";
import type { InProcessHttpServerHandle } from "#cli/dev/in-process-http.js";
import type { AgentInfoResult } from "#client/agent-info-types.js";
import {
  defaultDevelopmentExtensions,
  type DevelopmentExtensionSelection,
} from "#compiler/development-extensions.js";
import type { SessionAuthContext } from "#context/keys.js";
import type { EmbeddedSession } from "#embed/session.js";
import { watchAgent, type WatchAgentReloadEvent, type WatchedAgent } from "#embed/watch-agent.js";
import { registerInProcessRuntime, registerInProcessSubscriptions } from "#execution/hosts.js";
import { createInProcessRuntime, type InProcessRuntime } from "#execution/in-process/runtime.js";
import { passThroughBoundary } from "#execution/in-process/step-boundary.js";
import { createInProcessSubscriptionOwners } from "#execution/in-process/subscriptions.js";
import { createLogger, logError } from "#internal/logging.js";
import { createDevelopmentNitroArtifactsConfig } from "#internal/nitro/host/artifacts-config.js";
import { DevelopmentServerState } from "#internal/nitro/host/dev-server-state.js";
import type {
  DevelopmentServer,
  DevelopmentServerHandle,
  DevelopmentServerOptions,
} from "#internal/nitro/host/types.js";
import {
  createEveScheduleQueueTrigger,
  hasVercelScheduleCollections,
} from "#internal/schedules/consumer-route.js";
import { DEVELOPMENT_WORKER_APP_ROOT_ENV } from "#internal/workflow/development-world-protocol.js";
import { EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH } from "#protocol/routes.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { installInProcessLocalDevCapability } from "#runtime/local-dev-capability.js";
import { holdSessionAgent } from "#runtime/sessions/session-agent.js";
import type { SessionHandle } from "#shared/session.js";
import { installWorkflowSandboxLoader } from "#shared/workflow-sandbox.js";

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
  const restoreWorkflowSandbox = installWorkflowSandboxLoader(
    () => import("#compiled/run/index.js"),
  );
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
      const { shutdownInstrumentationProviders } = await import("#instrumentation/providers.js");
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
      const { createAgentInfoPayload } = await import("#internal/nitro/routes/info.js");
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
      const { createSession } = await import("#embed/session.js");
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
        const { shutdownInstrumentationProviders } = await import("#instrumentation/providers.js");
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
  let bootHttpPromise: Promise<InProcessHttpServerHandle> | undefined;
  let sharedRuntime: InProcessRuntime | undefined;
  let releaseAgent: (() => void) | undefined;
  let unregisterRuntime: (() => void) | undefined;
  let unregisterSubscriptions: (() => void) | undefined;
  let subscriptions: ReturnType<typeof createInProcessSubscriptionOwners> | undefined;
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
    if (bootHttpPromise !== undefined) {
      const pendingHttp = bootHttpPromise;
      bootHttpPromise = undefined;
      await pendingHttp.catch(() => undefined);
    }
    if (wroteServerState) {
      await serverState.remove().catch(() => undefined);
      wroteServerState = false;
    }
    await httpServer?.close().catch(() => undefined);
    await closePreboundServer().catch(() => undefined);
    unregisterSubscriptions?.();
    subscriptions?.close();
    unregisterRuntime?.();
    await sharedRuntime?.dispose().catch(() => undefined);
    releaseAgent?.();
    await devHandle?.close().catch(() => undefined);
    restoreEnv?.();
    restoreEnv = undefined;
    httpServer = undefined;
    sharedRuntime = undefined;
    releaseAgent = undefined;
    unregisterRuntime = undefined;
    unregisterSubscriptions = undefined;
    subscriptions = undefined;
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
        const liveAgent = new Proxy(dev.watched.agent, {
          get(_target, prop, receiver) {
            const current = dev.watched.agent;
            const value = Reflect.get(current, prop, receiver);
            return typeof value === "function" ? value.bind(current) : value;
          },
          getOwnPropertyDescriptor(_target, prop) {
            return Reflect.getOwnPropertyDescriptor(dev.watched.agent, prop);
          },
          has(_target, prop) {
            return Reflect.has(dev.watched.agent, prop);
          },
          ownKeys() {
            return Reflect.ownKeys(dev.watched.agent);
          },
        });
        const runtime = createInProcessRuntime(
          { agent: liveAgent },
          { callbackBaseUrl: boundUrl, stepBoundary: passThroughBoundary },
        );
        sharedRuntime = runtime;
        releaseAgent =
          dev.watched.agent.reference.kind === "runtime"
            ? holdSessionAgent(dev.watched.agent)
            : () => {};
        unregisterRuntime = registerInProcessRuntime(runtime);
        subscriptions = createInProcessSubscriptionOwners();
        unregisterSubscriptions = registerInProcessSubscriptions(subscriptions.owners);

        const ensureHttpServer = (): Promise<InProcessHttpServerHandle> => {
          bootHttpPromise ??= import("#cli/dev/in-process-http.js").then(
            async ({ startInProcessHttpServer }) => {
              if (closed) {
                throw new Error("In-process development server was closed during startup.");
              }
              const started = await startInProcessHttpServer({
                agent: dev.watched.agent,
                appRoot,
                attachRequestListener: false,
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
                runtime,
                server: preboundServer,
                serverId,
              });
              if (closed) {
                await started.close().catch(() => undefined);
                throw new Error("In-process development server was closed during startup.");
              }
              httpServer = started;
              activePreboundServer = undefined;
              return started;
            },
          );
          return bootHttpPromise;
        };

        preboundServer.on("request", (req: IncomingMessage, res: ServerResponse) => {
          void ensureHttpServer()
            .then((started) => started.handleRequest(req, res))
            .catch(() => {
              if (!res.headersSent) {
                res.statusCode = 503;
                res.setHeader("content-type", "application/json");
              }
              if (!res.writableEnded) {
                res.end(JSON.stringify({ error: "Development server is starting.", ok: false }));
              }
            });
        });

        preboundServer.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
          void ensureHttpServer()
            .then((started) => started.handleUpgrade(req, socket, head))
            .catch(() => {
              socket.destroy();
            });
        });

        if (options.interactiveClient === true) {
          setImmediate(() => {
            if (!closed) {
              void ensureHttpServer().catch((error) => {
                logError(log, "deferred in-process HTTP router startup failed", error);
              });
            }
          }).unref?.();
        } else {
          await ensureHttpServer();
          if (closed) throw new Error("In-process development server was closed during startup.");
        }

        const queueBaseUrl = process.env.VERCEL_QUEUE_BASE_URL;
        const queueToken = process.env.VERCEL_QUEUE_TOKEN;
        if (queueBaseUrl && queueToken) {
          const [{ PollingQueueClient }, { createScheduleCollectionConsumer }] = await Promise.all([
            import("#compiled/@vercel/queue/index.js"),
            import("#internal/nitro/routes/schedule-collection-consumer.js"),
          ]);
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
              runtime,
            },
          });
          let closedPoller = false;
          let pollerTimer: ReturnType<typeof setTimeout> | undefined;
          const pollOnce = async () => {
            try {
              const bundle = dev.watched.agent.compiled;
              if (!closedPoller && bundle?.compiledArtifactsSource !== undefined) {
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

        await serverState.write({ id: serverId, pid: process.pid, url: boundUrl });
        wroteServerState = true;
        return { appRoot, kind: "started", url: boundUrl };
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
      if (devHandle === undefined || sharedRuntime === undefined) {
        throw new Error("In-process development server is not running.");
      }
      const { createSession } = await import("#embed/session.js");
      return await createSession(devHandle.watched.agent, {
        identity: LOCAL_DEV_IDENTITY,
        runtime: sharedRuntime,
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
  const {
    finalizeInstrumentationProviders,
    registerInstrumentationProvider,
    seedInstrumentationProviders,
  } = await import("#instrumentation/providers.js");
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
      const { loadAuthoredModuleNamespace } = await import("#internal/authored-module-loader.js");
      mod = (await loadAuthoredModuleNamespace(entryPath, { appRoot })) as Record<string, unknown>;
    }
    if (mod.default !== undefined) {
      await registerInstrumentationProvider({ agentName, slot, value: mod.default });
    }
  }
  finalizeInstrumentationProviders({ serviceName: agentName });
}
