import { contextStorage } from "#context/container.js";
import { instrumentationLoaded } from "#instrumentation/providers.js";
import { wakeStartedSession } from "#runtime/start.js";

interface BuiltServer {
  fetch(request: Request): Response | Promise<Response>;
}

export interface EntryFetchOptions {
  waitUntil?(work: Promise<unknown>): void;
}

export interface EntryApp {
  fetch(request: Request, options?: EntryFetchOptions): Promise<Response>;
}

export interface EntryHandlerContext {
  waitUntil?(work: Promise<unknown>): void;
}

export interface EntryHandler {
  fetch(request: Request, env?: unknown, ctx?: EntryHandlerContext): Promise<Response>;
}

export interface EntryAppExports {
  readonly start: () => Promise<EntryApp>;
  createHandler(): EntryHandler;
  wakeSession(sessionId: string): Promise<void>;
}

const ASYNC_HOOKS_SPECIFIER = ["node", "async_hooks"].join(":");

async function ensureAsyncLocalStorage(): Promise<void> {
  if (contextStorage.kind === "async-local-storage") return;
  const globalRecord = globalThis as Record<string, unknown>;
  if (typeof globalRecord.AsyncLocalStorage === "function") return;
  try {
    const mod = (await import(ASYNC_HOOKS_SPECIFIER)) as { AsyncLocalStorage?: unknown };
    if (typeof mod.AsyncLocalStorage === "function") {
      globalRecord.AsyncLocalStorage = mod.AsyncLocalStorage;
    }
  } catch {
    return;
  }
}

export function createEntryAppStart(
  loadServer: () => Promise<BuiltServer>,
): () => Promise<EntryApp> {
  let started = false;
  return async () => {
    if (started) {
      throw new Error(
        "start() from eve:app was already called. Keep the app from the first call and pass it to the code that serves requests.",
      );
    }
    if (!instrumentationLoaded()) {
      throw new Error(
        "start() from eve:app ran before eve:instrumentation was imported. Import eve:instrumentation first in your entry, before eve:app.",
      );
    }
    if (contextStorage.kind !== "async-local-storage") {
      throw new Error(
        "start() from eve:app needs AsyncLocalStorage to serve requests. Without it, concurrent requests share one eve context and can act with each other's identity. Run the entry on a runtime that provides AsyncLocalStorage as a global, or build it with the node export condition.",
      );
    }
    started = true;
    const server = await loadServer();
    return {
      async fetch(request, options) {
        if (options?.waitUntil !== undefined) {
          Object.assign(request, { waitUntil: options.waitUntil });
        }
        return await server.fetch(request);
      },
    };
  };
}

export function createEntryApp(
  loadServer: () => Promise<BuiltServer>,
  loadInstrumentation: () => Promise<unknown>,
): EntryAppExports {
  const start = createEntryAppStart(loadServer);
  let booted: Promise<EntryApp> | undefined;

  const ensureBooted = (): Promise<EntryApp> => {
    if (booted !== undefined) return booted;
    booted = (async () => {
      await ensureAsyncLocalStorage();
      await loadInstrumentation();
      return await start();
    })();
    booted.catch(() => {
      booted = undefined;
    });
    return booted;
  };

  return {
    start,
    createHandler() {
      return {
        async fetch(request, _env, ctx) {
          const app = await ensureBooted();
          const waitUntil =
            typeof ctx?.waitUntil === "function" ? ctx.waitUntil.bind(ctx) : undefined;
          return await app.fetch(request, waitUntil === undefined ? undefined : { waitUntil });
        },
      };
    },
    async wakeSession(sessionId) {
      await ensureBooted();
      await wakeStartedSession(sessionId);
    },
  };
}
