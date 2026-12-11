import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { Runtime } from "#channel/types.js";
import {
  getDevelopmentEnvironmentFilePaths,
  loadDevelopmentEnvironmentFiles,
} from "#cli/dev/environment.js";
import type { InProcessHttpServerHandle } from "#cli/dev/in-process-http.js";
import type { AgentInfoResult } from "#client/agent-info-types.js";
import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import type { SessionAuthContext } from "#context/keys.js";
import type { EmbeddedSession } from "#hosts/local/dev-session.js";
import type { WatchAgentReloadEvent, WatchedAgent } from "#embed/watch-agent.js";
import type { LocalRuntime } from "#hosts/local/runtime.js";
import type { createInProcessSubscriptionOwners } from "#hosts/local/subscriptions.js";
import { DEVELOPMENT_WORKER_APP_ROOT_ENV } from "#internal/application/dev-environment.js";
import { findEveProjectRoot } from "#internal/eve-project-root.js";
import { createLogger, logError } from "#context/logging.js";
import { DevelopmentServerState } from "#internal/nitro/host/dev-server-state.js";
import { readEnvironmentPort } from "#internal/nitro/host/start-production-server.js";
import type {
  DevelopmentServer,
  DevelopmentServerHandle,
  DevelopmentServerOptions,
} from "#internal/nitro/host/types.js";
import { EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH } from "#protocol/routes.js";
import type { SubscriptionOwners } from "#runtime/subscriptions/owners.js";
import { readDevelopmentEnvironmentValues } from "#shared/development-env-files.js";
import { isErrnoCode } from "#shared/guards.js";
import type { SessionHandle } from "#shared/session.js";

const LOCAL_DEV_IDENTITY: SessionAuthContext = {
  attributes: {},
  authenticator: "local-dev",
  principalId: "local-dev",
  principalType: "local-dev",
};

const DEFAULT_DEVELOPMENT_SERVER_PORT = 2000;
const MAX_DEVELOPMENT_SERVER_PORT_ATTEMPTS = 10;

const log = createLogger("cli.dev.in-process");

async function listenOnDevelopmentPort(port: number | undefined, host: string): Promise<Server> {
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65_535)) {
    throw new Error(
      `Invalid development server port "${String(port)}". Expected an integer between 0 and 65535.`,
    );
  }
  const startPort = port ?? DEFAULT_DEVELOPMENT_SERVER_PORT;
  const attempts = port === undefined ? MAX_DEVELOPMENT_SERVER_PORT_ATTEMPTS : 1;
  for (let offset = 0; ; offset += 1) {
    const server = createServer();
    try {
      const listening = once(server, "listening");
      server.listen(startPort + offset, host);
      await listening;
      return server;
    } catch (error) {
      if (!isErrnoCode(error, "EADDRINUSE") || offset + 1 >= attempts) throw error;
    }
  }
}

export interface InProcessDevHandle {
  readonly watched: WatchedAgent;
  readonly readAgentInfo: () => Promise<AgentInfoResult | undefined>;
  ensureInstrumentation(): Promise<void>;
  createSession(): Promise<SessionHandle>;
  close(): Promise<void>;
}

export interface InProcessDevelopmentServer extends DevelopmentServer {
  readonly ready?: Promise<void>;
  readAgentInfo(): Promise<AgentInfoResult | undefined>;
  createSession(): Promise<SessionHandle>;
}

export interface StartInProcessDevOptions {
  readonly appRoot: string;
  readonly agentRoot?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly instrumentation?: boolean;
  readonly interactiveClient?: boolean;
  readonly isClosed?: () => boolean;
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
  const agentRoot = options.agentRoot ?? join(options.appRoot, "agent");
  const [
    { installWorkflowSandboxLoader },
    { watchAgent },
    { installInProcessLocalDevCapability },
    { defaultDevelopmentExtensions },
    authoredInstrumentationEntries,
  ] = await Promise.all([
    import("#shared/workflow-sandbox.js"),
    import("#embed/watch-agent.js"),
    import("#runtime/local-dev-capability.js"),
    import("#compiler/development-extensions.js"),
    options.instrumentation === true
      ? listAuthoredInstrumentationFiles(agentRoot)
      : Promise.resolve<readonly string[]>([]),
  ]);
  if (options.isClosed?.() === true) {
    throw new Error("In-process development server was closed during startup.");
  }
  const restoreWorkflowSandbox = installWorkflowSandboxLoader(
    () => import("#compiled/run/index.js"),
  );
  await loadDevelopmentEnvironmentFiles(options.appRoot);
  if (options.isClosed?.() === true) {
    restoreWorkflowSandbox();
    throw new Error("In-process development server was closed during startup.");
  }
  const restoreEnv = patchEnv({
    EVE_DEV: "1",
    [DEVELOPMENT_WORKER_APP_ROOT_ENV]: options.appRoot,
  });
  const restoreAll = () => {
    restoreWorkflowSandbox();
    restoreEnv();
  };

  let watched: WatchedAgent;
  let instrumentationPromise: Promise<void> | undefined;
  const ensureInstrumentation = (prelistedEntries?: readonly string[]): Promise<void> => {
    if (options.instrumentation !== true) return Promise.resolve();
    instrumentationPromise ??= loadInProcessInstrumentation(
      options.appRoot,
      agentRoot,
      basename(options.appRoot),
      prelistedEntries,
    ).catch((error) => {
      instrumentationPromise = undefined;
      throw error;
    });
    return instrumentationPromise;
  };
  const shutdownInstrumentation = async (): Promise<void> => {
    if (instrumentationPromise === undefined) return;
    await instrumentationPromise.catch(() => undefined);
    const { shutdownInstrumentationProviders } = await import("#instrumentation/providers.js");
    await shutdownInstrumentationProviders().catch(() => undefined);
  };
  try {
    if (options.instrumentation === true && authoredInstrumentationEntries.length > 0) {
      await ensureInstrumentation(authoredInstrumentationEntries);
    }
    if (options.isClosed?.() === true) {
      throw new Error("In-process development server was closed during startup.");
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
    if (options.isClosed?.() === true) {
      await watched.close().catch(() => undefined);
      throw new Error("In-process development server was closed during startup.");
    }
  } catch (error) {
    await shutdownInstrumentation();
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
        appRoot: options.appRoot,
        inProcess: {
          getAgent: () => watched.agent,
          runtime: undefined as never,
        },
        kind: "development",
      });
    } catch {
      return undefined;
    }
  };
  const sessions = new Set<EmbeddedSession>();

  return {
    ensureInstrumentation,
    readAgentInfo,
    watched,
    async createSession(): Promise<SessionHandle> {
      const [{ createSession }] = await Promise.all([
        import("#hosts/local/dev-session.js"),
        ensureInstrumentation(),
      ]);
      const session = await createSession(watched.agent, { identity: LOCAL_DEV_IDENTITY });
      sessions.add(session);
      return session;
    },
    async close(): Promise<void> {
      const open = [...sessions];
      sessions.clear();
      await Promise.allSettled(open.map((session) => session.end()));
      await watched.close();
      await shutdownInstrumentation();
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
  let bootDevPromise: Promise<void> | undefined;
  let readyPromise: Promise<void> | undefined;
  let bootHttpPromise: Promise<InProcessHttpServerHandle> | undefined;
  let sharedRuntime: LocalRuntime | undefined;
  let bootRuntimePromise: Promise<LocalRuntime> | undefined;
  let ensureRuntimeFn: (() => Promise<LocalRuntime>) | undefined;
  let releaseAgent: (() => void) | undefined;
  let unregisterRuntime: (() => void) | undefined;
  let unregisterSubscriptions: (() => void) | undefined;
  let subscriptions: ReturnType<typeof createInProcessSubscriptionOwners> | undefined;
  let bootSubscriptionsPromise:
    | Promise<ReturnType<typeof createInProcessSubscriptionOwners>>
    | undefined;
  let activePreboundServer: Server | undefined;
  let deferredHttpTimer: ReturnType<typeof setImmediate> | undefined;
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

  let cleanupPromise: Promise<void> | undefined;

  const assertOpen = (): void => {
    if (closed) throw new Error("In-process development server was closed during startup.");
  };

  const stopPoller = (): void => {
    stopSchedulePoller?.();
    stopSchedulePoller = undefined;
  };

  const runCleanup = async (): Promise<void> => {
    if (deferredHttpTimer !== undefined) {
      clearImmediate(deferredHttpTimer);
      deferredHttpTimer = undefined;
    }
    stopPoller();
    await closePreboundServer().catch(() => undefined);
    if (bootDevPromise !== undefined) {
      const pendingDev = bootDevPromise;
      bootDevPromise = undefined;
      await pendingDev.catch(() => undefined);
    }
    stopPoller();
    if (bootHttpPromise !== undefined) {
      const pendingHttp = bootHttpPromise;
      bootHttpPromise = undefined;
      await pendingHttp.catch(() => undefined);
    }
    if (bootRuntimePromise !== undefined) {
      const pendingRuntime = bootRuntimePromise;
      bootRuntimePromise = undefined;
      await pendingRuntime.catch(() => undefined);
    }
    if (bootSubscriptionsPromise !== undefined) {
      const pendingSubscriptions = bootSubscriptionsPromise;
      bootSubscriptionsPromise = undefined;
      await pendingSubscriptions.catch(() => undefined);
    }
    if (wroteServerState) {
      await serverState.remove().catch(() => undefined);
      wroteServerState = false;
    }
    await httpServer?.close().catch(() => undefined);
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
    ensureRuntimeFn = undefined;
    releaseAgent = undefined;
    unregisterRuntime = undefined;
    unregisterSubscriptions = undefined;
    subscriptions = undefined;
    devHandle = undefined;
  };

  const cleanup = (): Promise<void> => {
    cleanupPromise ??= runCleanup().finally(() => {
      cleanupPromise = undefined;
    });
    return cleanupPromise;
  };

  return {
    async start(): Promise<DevelopmentServerHandle> {
      const resolvedAppRoot = resolve(appRoot);
      const environmentPort =
        options.port === undefined
          ? readEnvironmentPort(
              process.env.PORT !== undefined
                ? process.env.PORT
                : readDevelopmentEnvironmentValues(
                    (await findEveProjectRoot(resolvedAppRoot)) ?? resolvedAppRoot,
                  ).get("PORT"),
            )
          : undefined;
      assertOpen();
      const existing = await serverState.read();
      assertOpen();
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
            environmentPort === undefined &&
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
      try {
        const preboundServer = await listenOnDevelopmentPort(
          options.port ?? environmentPort,
          bindHost,
        );
        activePreboundServer = preboundServer;
        assertOpen();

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
        let ensureHttpServer: (() => Promise<InProcessHttpServerHandle>) | undefined;

        const bootDev = async (): Promise<void> => {
          if (options.interactiveClient === true) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            assertOpen();
          }
          const dev = await startInProcessDev({
            appRoot,
            developmentExtensions: options.developmentExtensions,
            instrumentation: true,
            interactiveClient: options.interactiveClient ?? false,
            isClosed: () => closed,
            onError: (error, changedPath) => {
              logError(log, "in-process dev reload failed", error, { changedPath });
            },
            onReload: () => {
              generation += 1;
            },
          });
          devHandle = dev;
          assertOpen();

          const [
            { registerInProcessRuntime, registerInProcessSubscriptions },
            { holdSessionAgent },
          ] = await Promise.all([
            import("#execution/hosts.js"),
            import("#runtime/sessions/session-agent.js"),
          ]);
          assertOpen();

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
          releaseAgent =
            dev.watched.agent.reference.kind === "runtime"
              ? holdSessionAgent(dev.watched.agent)
              : () => {};

          const ensureRuntime = (): Promise<LocalRuntime> => {
            if (closed) {
              return Promise.reject(new Error("In-process development server is closed."));
            }
            bootRuntimePromise ??= (async () => {
              const [{ createLocalRuntime }] = await Promise.all([
                import("#hosts/local/runtime.js"),
                dev.ensureInstrumentation(),
              ]);
              assertOpen();
              const created = createLocalRuntime(
                { agent: liveAgent },
                { callbackBaseUrl: boundUrl },
              );
              sharedRuntime = created;
              return created;
            })().catch((error) => {
              bootRuntimePromise = undefined;
              throw error;
            });
            return bootRuntimePromise;
          };
          ensureRuntimeFn = ensureRuntime;

          const ensureSubscriptions = () => {
            if (closed) {
              return Promise.reject(new Error("In-process development server is closed."));
            }
            bootSubscriptionsPromise ??= import("#hosts/local/subscriptions.js")
              .then(({ createInProcessSubscriptionOwners }) => {
                assertOpen();
                const created = createInProcessSubscriptionOwners();
                subscriptions = created;
                return created;
              })
              .catch((error) => {
                bootSubscriptionsPromise = undefined;
                throw error;
              });
            return bootSubscriptionsPromise;
          };

          const lazyRuntime: Runtime = {
            createSession: async (input) => await (await ensureRuntime()).createSession(input),
            dispatchContinuation: async (input) =>
              await (await ensureRuntime()).dispatchContinuation(input),
            dispatchSession: async (input) => await (await ensureRuntime()).dispatchSession(input),
            resolveContinuation: async (token, opts) =>
              await (await ensureRuntime()).resolveContinuation(token, opts),
            getEventStream: async (sessionId, opts) =>
              await (await ensureRuntime()).getEventStream(sessionId, opts),
            getLineStream: async (sessionId, opts) =>
              await (await ensureRuntime()).getLineStream(sessionId, opts),
            getStreamTailIndex: async (sessionId) =>
              await (await ensureRuntime()).getStreamTailIndex(sessionId),
            readChildBinding: async (sessionId, childSessionId) =>
              await (
                await ensureRuntime()
              ).readChildBinding!(sessionId, childSessionId),
          };
          unregisterRuntime = registerInProcessRuntime(lazyRuntime);

          const lazySubscriptions: SubscriptionOwners & {
            retireSession(sessionId: string): Promise<void>;
          } = {
            deliver: async (bindingId, from, occurrence, source) =>
              bootSubscriptionsPromise === undefined
                ? false
                : await (
                    await bootSubscriptionsPromise
                  ).owners.deliver(bindingId, from, occurrence, source),
            emit: async (channelName, keys, occurrence, source) =>
              bootSubscriptionsPromise === undefined
                ? false
                : await (
                    await bootSubscriptionsPromise
                  ).owners.emit(channelName, keys, occurrence, source),
            find: async (bindingId) =>
              bootSubscriptionsPromise === undefined
                ? undefined
                : await (await bootSubscriptionsPromise).owners.find(bindingId),
            retire: async (bindingId) =>
              bootSubscriptionsPromise === undefined
                ? false
                : await (await bootSubscriptionsPromise).owners.retire(bindingId),
            retireSession: async (sessionId) => {
              if (bootSubscriptionsPromise !== undefined) {
                await (await bootSubscriptionsPromise).owners.retireSession(sessionId);
              }
            },
            start: async (binding, bundle, signal) =>
              await (await ensureSubscriptions()).owners.start(binding, bundle, signal),
          };
          unregisterSubscriptions = registerInProcessSubscriptions(lazySubscriptions);

          ensureHttpServer = (): Promise<InProcessHttpServerHandle> => {
            if (closed) {
              return Promise.reject(new Error("In-process development server is closed."));
            }
            bootHttpPromise ??= import("#cli/dev/in-process-http.js").then(
              async ({ startInProcessHttpServer }) => {
                assertOpen();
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
                  runtime: lazyRuntime,
                  server: preboundServer,
                  serverId,
                });
                if (closed) {
                  await started.close().catch(() => undefined);
                  assertOpen();
                }
                httpServer = started;
                activePreboundServer = undefined;
                return started;
              },
            );
            return bootHttpPromise;
          };

          if (options.interactiveClient !== true) {
            await ensureHttpServer();
            assertOpen();
          }

          const queueBaseUrl = process.env.VERCEL_QUEUE_BASE_URL;
          const queueToken = process.env.VERCEL_QUEUE_TOKEN;
          if (queueBaseUrl && queueToken) {
            const [
              { PollingQueueClient },
              { createScheduleCollectionConsumer },
              { createEveScheduleQueueTrigger, hasVercelScheduleCollections },
              { declared },
            ] = await Promise.all([
              import("#compiled/@vercel/queue/index.js"),
              import("#internal/nitro/routes/schedule-collection-consumer.js"),
              import("#schedules/internal/consumer-route.js"),
              import("#runtime/types.js"),
            ]);
            assertOpen();
            const endpoint = new URL(queueBaseUrl);
            const queue = new PollingQueueClient({
              deploymentId: null,
              region: "dev1",
              resolveBaseUrl: () => endpoint,
              token: queueToken,
            });
            const consumer = createScheduleCollectionConsumer({
              appRoot,
              inProcess: {
                getAgent: () => dev.watched.agent,
                runtime: lazyRuntime,
              },
              kind: "development",
            });
            let closedPoller = false;
            let pollerTimer: ReturnType<typeof setTimeout> | undefined;
            const pollOnce = async () => {
              try {
                const bundle = dev.watched.agent.compiled;
                if (!closedPoller && bundle !== undefined) {
                  const scheduleCollections = declared(bundle.resolvedAgent, "schedules").map(
                    (c) => ({ providerKind: c.definition.provider.kind }),
                  );
                  const agentName = bundle.resolvedAgent.config?.name;
                  if (
                    agentName !== undefined &&
                    hasVercelScheduleCollections({ scheduleCollections })
                  ) {
                    const trigger = createEveScheduleQueueTrigger(agentName);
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

          assertOpen();
          await serverState.write({ id: serverId, pid: process.pid, url: boundUrl });
          wroteServerState = true;
          if (options.interactiveClient === true) {
            const startDeferredHttp = ensureHttpServer;
            deferredHttpTimer = setImmediate(() => {
              deferredHttpTimer = undefined;
              if (!closed) {
                void startDeferredHttp().catch((error) => {
                  logError(log, "deferred in-process HTTP router startup failed", error);
                });
              }
            });
            deferredHttpTimer.unref?.();
          }
        };

        const activeBoot = bootDev();
        bootDevPromise = activeBoot;

        const waitForHttpServer = async (): Promise<InProcessHttpServerHandle> => {
          await activeBoot;
          if (ensureHttpServer === undefined) {
            throw new Error("In-process development server is not running.");
          }
          return await ensureHttpServer();
        };

        preboundServer.on("request", (req: IncomingMessage, res: ServerResponse) => {
          void waitForHttpServer()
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
          void waitForHttpServer()
            .then((started) => started.handleUpgrade(req, socket, head))
            .catch(() => {
              socket.destroy();
            });
        });

        if (options.interactiveClient === true) {
          readyPromise = activeBoot.catch(async (error) => {
            if (!closed) {
              closed = true;
              await cleanup();
            }
            throw error;
          });
          void readyPromise.catch(() => undefined);
          return { appRoot, kind: "started", url: boundUrl };
        }

        await activeBoot;
        assertOpen();
        return { appRoot, kind: "started", url: boundUrl };
      } catch (error) {
        closed = true;
        await cleanup();
        throw error;
      }
    },
    async close(): Promise<void> {
      closed = true;
      await cleanup();
    },
    get ready() {
      return readyPromise;
    },
    readAgentInfo: async () => {
      if (readyPromise !== undefined) await readyPromise;
      return await devHandle?.readAgentInfo();
    },
    async createSession(): Promise<SessionHandle> {
      if (readyPromise !== undefined) await readyPromise;
      if (closed || devHandle === undefined || ensureRuntimeFn === undefined) {
        throw new Error("In-process development server is not running.");
      }
      const [{ createSession }, runtime] = await Promise.all([
        import("#hosts/local/dev-session.js"),
        ensureRuntimeFn(),
      ]);
      return await createSession(devHandle.watched.agent, {
        identity: LOCAL_DEV_IDENTITY,
        runtime,
      });
    },
  };
}

const INSTRUMENTATION_EXT = /\.(ts|mts|cts|js|mjs|cjs)$/;

async function listAuthoredInstrumentationFiles(agentRoot: string): Promise<readonly string[]> {
  try {
    return (await readdir(join(agentRoot, "instrumentation")))
      .filter((name) => INSTRUMENTATION_EXT.test(name))
      .sort();
  } catch {
    return [];
  }
}

async function loadInProcessInstrumentation(
  appRoot: string,
  agentRoot: string,
  agentName: string,
  prelistedEntries?: readonly string[],
): Promise<void> {
  const [
    {
      finalizeInstrumentationProviders,
      registerInstrumentationProvider,
      seedInstrumentationProviders,
    },
    entries,
  ] = await Promise.all([
    import("#instrumentation/providers.js"),
    prelistedEntries !== undefined
      ? Promise.resolve(prelistedEntries)
      : listAuthoredInstrumentationFiles(agentRoot),
  ]);
  seedInstrumentationProviders();
  const dir = join(agentRoot, "instrumentation");
  const entryPaths = entries.map((name) => join(dir, name));
  let fallbackLoader:
    | {
        readonly graph?: import("#internal/authored-module-graph.js").AuthoredModuleGraph;
        readonly loadAuthoredModuleNamespace: typeof import("#internal/authored-module-loader.js").loadAuthoredModuleNamespace;
      }
    | undefined;
  for (let i = 0; i < entries.length; i += 1) {
    const name = entries[i]!;
    const entryPath = entryPaths[i]!;
    const slot = name.replace(INSTRUMENTATION_EXT, "");
    let mod: Record<string, unknown>;
    try {
      mod = (await import(pathToFileURL(entryPath).href)) as Record<string, unknown>;
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code !== "ERR_MODULE_NOT_FOUND" && code !== "ERR_UNKNOWN_FILE_EXTENSION") throw error;
      if (fallbackLoader === undefined) {
        const [{ loadAuthoredModuleNamespace }, { createAuthoredModuleGraph }] = await Promise.all([
          import("#internal/authored-module-loader.js"),
          import("#internal/authored-module-graph.js"),
        ]);
        const remainingPaths = entryPaths.slice(i);
        fallbackLoader = {
          graph:
            remainingPaths.length > 1
              ? createAuthoredModuleGraph(remainingPaths, { appRoot })
              : undefined,
          loadAuthoredModuleNamespace,
        };
      }
      mod = (await fallbackLoader.loadAuthoredModuleNamespace(entryPath, {
        appRoot,
        ...(fallbackLoader.graph !== undefined && { graph: fallbackLoader.graph }),
      })) as Record<string, unknown>;
    }
    if (mod.default !== undefined) {
      await registerInstrumentationProvider({ agentName, slot, value: mod.default });
    }
  }
  finalizeInstrumentationProviders({ serviceName: agentName });
}
