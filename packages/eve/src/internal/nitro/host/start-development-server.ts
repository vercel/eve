import { randomBytes, randomUUID } from "node:crypto";
import { basename } from "node:path";

import { handleDevelopmentModelCredentialRequest } from "#internal/model-auth/development-broker-server.js";
import { EVE_DEV_ENV_FLAG } from "#internal/application/optional-package-install.js";
import { defaultDevelopmentExtensions } from "#compiler/development-extensions.js";
import { loadDevelopmentEnvironmentFiles } from "#cli/dev/environment.js";
import { resolveDiscoveryProject } from "#discover/project.js";
import { installLocalDevCapabilityEnvironment } from "#runtime/local-dev-capability.js";
import {
  pruneLocalSandboxTemplatesInBackground,
  stopDevelopmentSandboxResources,
} from "#execution/sandbox/bindings/local.js";
import {
  createDevelopmentSandboxRunId,
  EVE_DEVELOPMENT_SANDBOX_RUN_ID_ENV,
} from "#execution/sandbox/development-run.js";
import { detectPackageManager, type PackageManagerKind } from "#setup/package-manager.js";
import { eveDevArguments } from "#setup/primitives/index.js";
import { devBootPhase } from "#internal/dev-boot-progress.js";
import { toErrorMessage } from "#shared/errors.js";
import { isLoopbackServerUrl } from "#shared/network-address.js";
import { DEVELOPMENT_WORKFLOW_SECRET_ENV } from "#internal/application/dev-transport.js";
import {
  DEVELOPMENT_WORKER_APP_ROOT_ENV,
  usesParentDevelopmentWorkflowWorld,
} from "#internal/workflow/development-world-protocol.js";
import {
  createParentDevelopmentWorkflowWorld,
  type ParentDevelopmentWorkflowWorld,
} from "#internal/workflow/development-world-server.js";

import { createDevelopmentBuilds } from "#internal/nitro/host/dev-build-host.js";
import { DevHostSupervisor } from "#internal/nitro/host/dev-host-supervisor.js";
import type { AuthoredSourceWatcherHandle } from "#internal/nitro/host/dev-authored-source-watcher.js";
import { removeDevelopmentHostWorkspace } from "#internal/nitro/host/dev-host-workspace.js";
import { createDevelopmentAuthoredRebuildCoordinator } from "#internal/nitro/host/dev-authored-rebuild-coordinator.js";
import {
  EVE_DEV_RUNTIME_ARTIFACTS_REBUILD_ROUTE_PATH,
  EVE_DEV_RUNTIME_ARTIFACTS_RESUME_ROUTE_PATH,
  EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH,
  EVE_DEV_RUNTIME_ARTIFACTS_SUSPEND_ROUTE_PATH,
  EVE_HEALTH_ROUTE_PATH,
} from "#protocol/routes.js";
import {
  DEFAULT_DEVELOPMENT_SERVER_HOST,
  DevelopmentServerState,
  normalizeDevelopmentServerClientUrl,
  type DevelopmentServerRecord,
} from "#internal/nitro/host/dev-server-state.js";
import {
  readDevelopmentServerEnvironmentPort,
  resolveDevelopmentServerPorts,
} from "#internal/nitro/host/ports.js";
import { handleDevRuntimeArtifactsRequest } from "#internal/nitro/routes/dev-runtime-artifacts.js";
import { readDevelopmentServerId } from "#services/dev-client/runtime-artifacts.js";
import { readActiveDevelopmentRuntimeArtifactsSnapshot } from "#internal/nitro/dev-runtime-artifacts.js";
import {
  activateDevelopmentGeneration,
  discardDevelopmentGeneration,
} from "#internal/nitro/development-generation.js";
import type {
  DevelopmentServer,
  DevelopmentServerHandle,
  DevelopmentServerOptions,
  PreparedDevelopmentApplicationHost,
  StartedDevelopmentServer,
} from "#internal/nitro/host/types.js";

const DEVELOPMENT_SERVER_READINESS_TIMEOUT_MS = 1_000;
const WORKFLOW_LOCAL_BASE_URL_ENV = "WORKFLOW_LOCAL_BASE_URL";
const PORT_ENV = "PORT";

interface DevelopmentServerStartResult {
  readonly handle: DevelopmentServerHandle;
  readonly close: (() => Promise<void>) | undefined;
}

async function isRecordedServerRunning(record: DevelopmentServerRecord): Promise<boolean> {
  return (
    (await readDevelopmentServerId({
      serverUrl: record.url,
      timeoutMs: DEVELOPMENT_SERVER_READINESS_TIMEOUT_MS,
    })) === record.id
  );
}

function isAddressInUseError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === "EADDRINUSE";
}

async function detectDevelopmentCommandPackageManager(
  appRoot: string,
): Promise<PackageManagerKind> {
  try {
    return (await detectPackageManager(appRoot)).kind;
  } catch {
    return "pnpm";
  }
}

async function formatDevelopmentServerConnectCommand(
  appRoot: string,
  serverUrl: string,
): Promise<string> {
  const packageManager = await detectDevelopmentCommandPackageManager(appRoot);
  return [
    packageManager,
    ...eveDevArguments(packageManager).slice(0, -1),
    "remote",
    "connect",
    "--url",
    serverUrl,
  ].join(" ");
}

async function createDevelopmentServerAlreadyRunningError(
  appRoot: string,
  serverUrl: string,
): Promise<Error> {
  const connectCommand = await formatDevelopmentServerConnectCommand(appRoot, serverUrl);
  return new Error(
    [
      "A dev server is already running for this eve agent.",
      `To connect to the existing instance, run: ${connectCommand}`,
    ].join("\n"),
  );
}

function addDevelopmentControlHandler(input: {
  readonly appRoot: string;
  readonly devServer: DevHostSupervisor;
  readonly getWatcher: () => AuthoredSourceWatcherHandle | undefined;
  readonly workflowWorld: ParentDevelopmentWorkflowWorld | undefined;
  readonly transportSecret: string;
  readonly serverId: string;
}): void {
  input.devServer.setControlHandler(async (request) => {
    const credentialResponse = await handleDevelopmentModelCredentialRequest(request, {
      appRoot: input.appRoot,
      secret: input.transportSecret,
    });
    if (credentialResponse !== undefined) return credentialResponse;
    const worldResponse = await input.workflowWorld?.handleRequest(request);
    if (worldResponse !== undefined) {
      return worldResponse;
    }
    const url = new URL(request.url);
    if (url.pathname === EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH && request.method === "GET") {
      return handleDevRuntimeArtifactsRequest({ appRoot: input.appRoot, serverId: input.serverId });
    }
    const isSuspendRequest =
      url.pathname === EVE_DEV_RUNTIME_ARTIFACTS_SUSPEND_ROUTE_PATH && request.method === "POST";
    const isResumeRequest =
      url.pathname === EVE_DEV_RUNTIME_ARTIFACTS_RESUME_ROUTE_PATH && request.method === "POST";
    const isRebuildRequest =
      url.pathname === EVE_DEV_RUNTIME_ARTIFACTS_REBUILD_ROUTE_PATH &&
      (request.method === "GET" || request.method === "POST");
    if (!isSuspendRequest && !isResumeRequest && !isRebuildRequest) {
      return undefined;
    }
    const watcher = input.getWatcher();
    if (watcher === undefined) {
      return Response.json({ error: "The development server is still starting." }, { status: 503 });
    }
    const leaseId = url.searchParams.get("lease");
    if ((isSuspendRequest || isResumeRequest) && (leaseId === null || leaseId.length === 0)) {
      return Response.json({ error: "A suspension lease is required." }, { status: 400 });
    }
    if (isSuspendRequest) {
      await watcher.suspend(leaseId!);
      return Response.json({ suspended: true });
    }
    if (isResumeRequest) {
      await watcher.resume(leaseId!, { silent: url.searchParams.get("silent") === "1" });
      return handleDevRuntimeArtifactsRequest({ appRoot: input.appRoot, serverId: input.serverId });
    }
    if (url.searchParams.get("force") === "1") {
      await watcher.rebuild();
    } else {
      await watcher.flush();
    }
    return handleDevRuntimeArtifactsRequest({ appRoot: input.appRoot, serverId: input.serverId });
  });
}

function createDevelopmentWorkflowWorld(input: {
  readonly appRoot: string;
  readonly resume?: boolean;
  readonly preparedHost: PreparedDevelopmentApplicationHost;
  readonly transportSecret: string;
}): ParentDevelopmentWorkflowWorld | undefined {
  if (
    !usesParentDevelopmentWorkflowWorld(
      input.preparedHost.compileResult.manifest.config.experimental?.workflow?.world,
    )
  ) {
    if (input.resume) {
      throw new Error("--resume is supported only with the built-in local Workflow World.");
    }
    return undefined;
  }
  return createParentDevelopmentWorkflowWorld({
    agentName: input.preparedHost.compileResult.manifest.config.name,
    resume: input.resume,
    appRoot: input.appRoot,
    resolveActiveGenerationId: () => {
      const snapshot = readActiveDevelopmentRuntimeArtifactsSnapshot(input.appRoot);
      if (snapshot === undefined) {
        throw new Error("Development runtime generation is unavailable.");
      }
      return basename(snapshot.snapshotRoot);
    },
    transportSecret: input.transportSecret,
  });
}

function installWorkflowTransportEnvironment(appRoot: string, secret: string): () => void {
  return installEnvironmentVariables({
    [DEVELOPMENT_WORKFLOW_SECRET_ENV]: secret,
    [DEVELOPMENT_WORKER_APP_ROOT_ENV]: appRoot,
  });
}

function installWorkflowLocalQueueEnvironment(serverUrl: string): () => void {
  const url = new URL(normalizeDevelopmentServerClientUrl(serverUrl));
  const values: Record<string, string> = { [WORKFLOW_LOCAL_BASE_URL_ENV]: url.origin };
  if (url.port) {
    values[PORT_ENV] = url.port;
  }
  return installEnvironmentVariables(values);
}

function installEnvironmentVariables(values: Readonly<Record<string, string>>): () => void {
  const previousValues = Object.fromEntries(
    Object.keys(values).map((name) => [name, process.env[name]]),
  );

  Object.assign(process.env, values);

  return () => {
    for (const [name, previousValue] of Object.entries(previousValues)) {
      if (previousValue === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previousValue;
      }
    }
  };
}

function restoreDevelopmentSandboxRunId(previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env[EVE_DEVELOPMENT_SANDBOX_RUN_ID_ENV];
    return;
  }
  process.env[EVE_DEVELOPMENT_SANDBOX_RUN_ID_ENV] = previous;
}

async function disposeCollectingErrors(cleanup: AsyncDisposableStack): Promise<unknown[]> {
  try {
    await cleanup.disposeAsync();
    return [];
  } catch (error) {
    return collectSuppressedErrors(error);
  }
}

function collectSuppressedErrors(error: unknown): unknown[] {
  return error instanceof SuppressedError
    ? [...collectSuppressedErrors(error.suppressed), error.error]
    : [error];
}

function createCleanupError(errors: readonly unknown[]): Error | undefined {
  if (errors.length === 0) {
    return undefined;
  }

  if (errors.length === 1) {
    const error = errors[0];
    return error instanceof Error
      ? error
      : new Error(`Failed to close the development server: ${toErrorMessage(error)}`, {
          cause: error,
        });
  }

  return new AggregateError(errors, "Multiple development-server resources failed to close.");
}

async function listenForDevelopmentServer(input: {
  readonly devServer: DevHostSupervisor;
  readonly host: string;
  readonly port: number | string | undefined;
  readonly retryOnAddressInUse: boolean;
}) {
  const ports = resolveDevelopmentServerPorts({
    port: input.port,
    retryOnAddressInUse: input.retryOnAddressInUse,
  });
  let lastError: unknown;

  for (const port of ports) {
    const server = input.devServer.listen({
      hostname: input.host,
      port,
    });

    try {
      await server.ready();
      return server;
    } catch (error) {
      lastError = error;
      await server.close().catch(() => {});

      if (!isAddressInUseError(error) || !input.retryOnAddressInUse) {
        throw error;
      }
    }
  }

  throw new Error(
    `Failed to start Nitro dev server after ${ports.length} attempts. Tried ports ${ports.join(", ")}.`,
    {
      cause: lastError,
    },
  );
}

async function startNitroDevelopmentServer(
  rootDir: string,
  options: DevelopmentServerOptions,
): Promise<DevelopmentServerStartResult> {
  process.env[EVE_DEV_ENV_FLAG] ??= "1";

  const developmentExtensions = options.developmentExtensions ?? defaultDevelopmentExtensions();
  const project = await resolveDiscoveryProject(rootDir);
  await loadDevelopmentEnvironmentFiles(project.appRoot);

  const environmentPort = readDevelopmentServerEnvironmentPort();
  const requestedPort = options.port ?? environmentPort;
  const hasExplicitServerConfiguration =
    options.resume === true ||
    options.developmentExtensions !== undefined ||
    options.host !== undefined ||
    options.port !== undefined ||
    environmentPort !== undefined;
  const state = new DevelopmentServerState(project);
  const existingRecord = await state.read();

  if (
    existingRecord !== undefined &&
    isLoopbackServerUrl(existingRecord.url) &&
    (await isRecordedServerRunning(existingRecord))
  ) {
    if (options.existing === "attach-if-unconfigured" && !hasExplicitServerConfiguration) {
      return {
        handle: { kind: "existing", appRoot: project.appRoot, url: existingRecord.url },
        close: undefined,
      };
    }
    throw await createDevelopmentServerAlreadyRunningError(project.appRoot, existingRecord.url);
  }
  await state.remove();
  const serverId = randomUUID();

  const cleanup = new AsyncDisposableStack();
  const previousDevelopmentSandboxRunId = process.env[EVE_DEVELOPMENT_SANDBOX_RUN_ID_ENV];
  const developmentSandboxRunId = createDevelopmentSandboxRunId();
  process.env[EVE_DEVELOPMENT_SANDBOX_RUN_ID_ENV] = developmentSandboxRunId;
  cleanup.defer(() => restoreDevelopmentSandboxRunId(previousDevelopmentSandboxRunId));
  let listenerClosed = true;
  cleanup.defer(async () => {
    if (listenerClosed) {
      const current = await state.read().catch(() => undefined);
      if (current?.id === serverId) {
        await state.remove().catch(() => {});
      }
    }
  });
  let restoreLocalDevCapabilityEnvironment: (() => void) | undefined;
  let restoreWorkflowLocalQueueEnvironment: (() => void) | undefined;
  let restoreWorkflowTransportEnvironment: (() => void) | undefined;
  cleanup.defer(() => {
    restoreWorkflowLocalQueueEnvironment?.();
    restoreWorkflowTransportEnvironment?.();
    restoreLocalDevCapabilityEnvironment?.();
  });
  cleanup.defer(
    async () =>
      await stopDevelopmentSandboxResources({
        devRunId: developmentSandboxRunId,
        log: (message) => console.warn(`[eve:dev] ${message}`),
      }),
  );
  const builds = createDevelopmentBuilds();
  const build = builds.begin();
  cleanup.defer(() => build.close());
  cleanup.defer(() => builds.close());
  let authoredSourceWatcher: AuthoredSourceWatcherHandle | undefined;
  let initialGenerationPublished = false;
  let initialWorkspaceTransferred = false;

  try {
    const preparedHost = await devBootPhase(
      "compiling agent",
      () => build.prepare({ appRoot: project.appRoot, developmentExtensions }),
      options.onBootProgress,
    );
    cleanup.defer(async () => {
      if (!initialWorkspaceTransferred) {
        await removeDevelopmentHostWorkspace(preparedHost.workspace);
      }
    });
    cleanup.defer(async () => {
      if (!initialGenerationPublished) {
        await discardDevelopmentGeneration(preparedHost.generation);
      }
    });
    pruneLocalSandboxTemplatesInBackground(preparedHost.appRoot);
    const devServer = new DevHostSupervisor();
    cleanup.defer(async () => {
      try {
        await devServer.close();
      } catch (error) {
        listenerClosed = false;
        throw error;
      }
    });
    const workflowTransportSecret = randomBytes(32).toString("base64url");
    devServer.setClientAddressSecret(workflowTransportSecret);
    restoreWorkflowTransportEnvironment = installWorkflowTransportEnvironment(
      project.appRoot,
      workflowTransportSecret,
    );
    const workflowWorld = createDevelopmentWorkflowWorld({
      appRoot: project.appRoot,
      preparedHost,
      resume: options.resume,
      transportSecret: workflowTransportSecret,
    });
    if (workflowWorld !== undefined) {
      cleanup.defer(async () => await workflowWorld.close());
    }
    const onRuntimePruned =
      workflowWorld === undefined ? undefined : () => workflowWorld.reconcileExpiredRuns();
    addDevelopmentControlHandler({
      appRoot: project.appRoot,
      devServer,
      getWatcher: () => authoredSourceWatcher,
      workflowWorld,
      transportSecret: workflowTransportSecret,
      serverId,
    });
    const hostname = options.host ?? DEFAULT_DEVELOPMENT_SERVER_HOST;
    const retryOnAddressInUse = requestedPort === undefined;
    const server = await devBootPhase(
      "binding port",
      () =>
        listenForDevelopmentServer({
          devServer,
          host: hostname,
          port: requestedPort,
          retryOnAddressInUse,
        }),
      options.onBootProgress,
    );

    if (!server.url) {
      throw new Error("Nitro dev server did not expose a URL.");
    }

    const serverUrl = normalizeDevelopmentServerClientUrl(server.url);
    restoreWorkflowLocalQueueEnvironment = installWorkflowLocalQueueEnvironment(serverUrl);
    restoreLocalDevCapabilityEnvironment = installLocalDevCapabilityEnvironment({
      appRoot: project.appRoot,
      serverUrl,
    });
    await devBootPhase(
      "building dev bundle",
      async () => {
        const payload = await build.buildHost(preparedHost);
        build.close();
        await activateDevelopmentGeneration({
          appRoot: preparedHost.appRoot,
          generation: preparedHost.generation,
        });
        initialGenerationPublished = true;
        const workspace = preparedHost.workspace;
        initialWorkspaceTransferred = true;
        await devServer.swapTo({
          dispose: async () => await removeDevelopmentHostWorkspace(workspace),
          entry: payload.entry,
          workerData: payload.workerData,
        });
      },
      options.onBootProgress,
    );
    devServer.prepareSpare();
    void fetch(new URL(EVE_HEALTH_ROUTE_PATH, serverUrl))
      .then(async (response) => await response.body?.cancel())
      .catch(() => undefined);
    await workflowWorld?.start();

    const rebuildCoordinator = await createDevelopmentAuthoredRebuildCoordinator({
      builds,
      developmentExtensions,
      devServer,
      initialHost: preparedHost,
      onRuntimePruned,
    });
    cleanup.defer(async () => await rebuildCoordinator.close());

    const watcher = await devBootPhase(
      "starting file watcher",
      async () => {
        const { startAuthoredSourceWatcher } =
          await import("#internal/nitro/host/dev-authored-source-watcher.js");
        return startAuthoredSourceWatcher({
          coordinator: rebuildCoordinator,
          preparedHost,
        });
      },
      options.onBootProgress,
    );
    authoredSourceWatcher = watcher;
    cleanup.defer(async () => {
      builds.close();
      await watcher.close();
    });
    await state.write({ url: serverUrl, pid: process.pid, id: serverId });
    const owned = cleanup.move();
    const close = createServerClose(owned);
    return {
      handle: { kind: "started", appRoot: project.appRoot, url: serverUrl },
      close,
    };
  } catch (error) {
    const cleanupErrors = await disposeCollectingErrors(cleanup);

    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        `${toErrorMessage(error)} Cleanup also failed.`,
        { cause: error },
      );
    }

    throw error;
  }
}

function createServerClose(owned: AsyncDisposableStack): () => Promise<void> {
  let closePromise: Promise<void> | undefined;

  return (): Promise<void> => {
    closePromise ??= (async () => {
      const cleanupError = createCleanupError(await disposeCollectingErrors(owned));
      if (cleanupError !== undefined) {
        throw cleanupError;
      }
    })();
    return closePromise;
  };
}

export function createDevelopmentServer(
  rootDir: string,
  options?: DevelopmentServerOptions & { existing?: "reject" },
): DevelopmentServer<StartedDevelopmentServer>;
export function createDevelopmentServer(
  rootDir: string,
  options?: DevelopmentServerOptions,
): DevelopmentServer;
export function createDevelopmentServer(
  rootDir: string,
  options: DevelopmentServerOptions = {},
): DevelopmentServer {
  let startPromise: Promise<DevelopmentServerHandle> | undefined;
  let closeStartedServer: (() => Promise<void>) | undefined;

  return {
    start(): Promise<DevelopmentServerHandle> {
      if (startPromise !== undefined) {
        throw new Error("DevelopmentServer.start() was already called.");
      }

      startPromise = startNitroDevelopmentServer(rootDir, options).then(({ handle, close }) => {
        closeStartedServer = close;
        return handle;
      });
      return startPromise;
    },
    async close(): Promise<void> {
      if (startPromise === undefined) {
        return;
      }

      await startPromise.catch(() => undefined);
      await closeStartedServer?.();
    },
  };
}
