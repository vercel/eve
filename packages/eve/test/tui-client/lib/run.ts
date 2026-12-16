import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AgentServerHandle, startAgentServer } from "./server.ts";
import { theme } from "./theme.ts";

export type RunCleanup = () => Promise<void> | void;

export interface RunTargetRequest {
  readonly app: string;
  readonly port?: number;
  readonly startEnv?: NodeJS.ProcessEnv;
}

export interface RunEnvironmentContext {
  target(input: RunTargetRequest): Promise<AgentServerHandle>;
  cleanup(cleanup: RunCleanup): void;
}

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.unref();
    probe.once("error", () => resolve(false));
    probe.listen({ host: "127.0.0.1", port }, () => {
      probe.close(() => resolve(true));
    });
  });
}

function printErrorChain(error: unknown): void {
  let current: unknown = error;
  let depth = 0;
  while (current != null && depth < 5) {
    const e = current as {
      name?: string;
      message?: string;
      statusCode?: number;
      url?: string;
      responseBody?: unknown;
      data?: unknown;
      cause?: unknown;
    };
    console.error(theme.danger(`[error depth=${depth}]`), {
      data: e.data,
      message: e.message,
      name: e.name,
      responseBody: e.responseBody,
      statusCode: e.statusCode,
      url: e.url,
    });
    current = e.cause;
    depth += 1;
  }
}

export function runEnvironment(
  name: string,
  fn: (context: RunEnvironmentContext) => Promise<void>,
): void {
  void (async () => {
    const cleanups: RunCleanup[] = [];
    const shutdown = new AbortController();
    let nextPort = Number(process.env.PORT ?? 3000);
    let stopPromise: Promise<void> | undefined;

    const resolveTarget = async (input: RunTargetRequest): Promise<AgentServerHandle> => {
      shutdown.signal.throwIfAborted();
      let port = input.port;
      if (port === undefined) {
        while (!(await portIsFree(nextPort))) {
          nextPort += 1;
        }
        port = nextPort;
        nextPort += 1;
      }

      const startEnv: NodeJS.ProcessEnv = { ...(input.startEnv ?? process.env) };
      let workflowDataDir: string | undefined;
      if (startEnv.WORKFLOW_LOCAL_DATA_DIR === undefined) {
        workflowDataDir = await mkdtemp(join(tmpdir(), "eve-e2e-workflow-"));
        startEnv.WORKFLOW_LOCAL_DATA_DIR = workflowDataDir;
      }
      if (startEnv.EVE_DEV_STATE_DIR === undefined) {
        startEnv.EVE_DEV_STATE_DIR = join(startEnv.WORKFLOW_LOCAL_DATA_DIR, "eve-state");
      }

      let activeServer: AgentServerHandle | undefined;
      let startPromise: Promise<AgentServerHandle> | undefined;
      cleanups.push(async () => {
        try {
          await startPromise?.catch(() => undefined);
          await activeServer?.stop();
        } finally {
          if (workflowDataDir !== undefined) {
            await rm(workflowDataDir, { force: true, recursive: true });
          }
        }
      });

      startPromise = startAgentServer({
        appName: input.app,
        port,
        signal: shutdown.signal,
        startEnv,
      });
      activeServer = await startPromise;
      return activeServer;
    };

    const stopAll = async () => {
      if (stopPromise !== undefined) return stopPromise;

      stopPromise = (async () => {
        shutdown.abort();
        const results = await Promise.allSettled(cleanups.toReversed().map((cleanup) => cleanup()));
        const errors = results
          .filter((result): result is PromiseRejectedResult => result.status === "rejected")
          .map((result) => result.reason);
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) {
          throw new AggregateError(errors, `${name} cleanup failed with multiple errors.`);
        }
      })();

      return stopPromise;
    };

    const onSignal = (signal: NodeJS.Signals) => {
      console.log(theme.muted(`\n[tui] received ${signal}, shutting down...`));
      void stopAll()
        .catch((error: unknown) => {
          console.error(theme.danger("\n[tui] smoke test cleanup failed:"), error);
          printErrorChain(error);
        })
        .finally(() => process.exit(130));
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    let cleanupError: unknown;
    let runError: unknown;
    try {
      await fn({
        cleanup: (cleanup) => cleanups.push(cleanup),
        target: resolveTarget,
      });
    } catch (error) {
      runError = error;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      try {
        await stopAll();
      } catch (error) {
        cleanupError = error;
      }
    }

    if (runError !== undefined && cleanupError !== undefined) {
      throw new AggregateError([runError, cleanupError], `${name} failed and cleanup also failed.`);
    }

    if (runError !== undefined) {
      throw runError;
    }

    if (cleanupError !== undefined) {
      throw cleanupError;
    }
  })().catch((error) => {
    console.error(theme.danger(`\n[tui] ${name} failed:`), error);
    printErrorChain(error);
    process.exitCode = 1;
  });
}
