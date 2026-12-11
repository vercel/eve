import { loadAgent, type LoadAgentOptions } from "#embed/load-agent.js";
import { holdSessionAgent, type SessionAgent } from "#runtime/sessions/session-agent.js";

export interface WatchAgentReloadEvent {
  readonly agent: SessionAgent;
  readonly changedPath?: string;
  readonly generation: number;
}

export interface WatchAgentOptions extends Omit<LoadAgentOptions, "cacheBust" | "version"> {
  readonly beforeReload?: (changedPath?: string) => Promise<void> | void;
  readonly debounceMs?: number;
  readonly extraWatchPaths?: readonly string[];
  readonly onReload?: (event: WatchAgentReloadEvent) => void;
  readonly onError?: (error: unknown, changedPath?: string) => void;
}

export interface WatchedAgent {
  readonly agent: SessionAgent;
  readonly generation: number;
  pause(): void;
  resume(): Promise<void>;
  reload(changedPath?: string): Promise<SessionAgent>;
  close(): Promise<void>;
}

const DEFAULT_DEBOUNCE_MS = 75;
const IGNORED_PATTERN = /(^|[/\\])(\.git|\.eve|node_modules)([/\\]|$)/;

export async function watchAgent(
  agentRoot: string,
  options: WatchAgentOptions = {},
): Promise<WatchedAgent> {
  const chokidarPromise = import("#compiled/chokidar/index.js");
  let generation = 0;
  let closed = false;
  let paused = false;
  let initialized = false;
  let pendingReloadPath: string | undefined;
  let pendingTimerPath: string | undefined;
  let pendingNonMarkdown = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current!: SessionAgent;
  let releaseCurrent: () => void = () => {};
  let inflight: Promise<SessionAgent> = Promise.resolve(undefined as never);

  const reload = async (changedPath?: string, forceFull?: boolean): Promise<SessionAgent> => {
    const run = async (): Promise<SessionAgent> => {
      if (closed) return current;
      const nextGeneration = generation + 1;
      const token = `${nextGeneration}-${Date.now()}`;
      try {
        await options.beforeReload?.(changedPath);
        if (closed) return current;
        const isMarkdownAsset =
          forceFull !== true && changedPath !== undefined && /\.(md|mdx)$/i.test(changedPath);
        const next = await loadAgent(agentRoot, {
          appRoot: options.appRoot,
          cacheBust: token,
          developmentExtensions: options.developmentExtensions,
          ...(isMarkdownAsset && { previous: current }),
        });
        if (closed) return current;
        const releaseNext = holdSessionAgent(next);
        const releasePrevious = releaseCurrent;
        current = next;
        generation = nextGeneration;
        releaseCurrent = releaseNext;
        releasePrevious();
        options.onReload?.({ agent: next, changedPath, generation });
        return next;
      } catch (error) {
        options.onError?.(error, changedPath);
        return current;
      }
    };
    inflight = inflight.then(run, run);
    return await inflight;
  };

  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const watchTargets =
    options.extraWatchPaths !== undefined && options.extraWatchPaths.length > 0
      ? [agentRoot, ...options.extraWatchPaths]
      : agentRoot;
  const scheduleReload = (changedPath: string) => {
    if (closed) return;
    if (!/\.(md|mdx)$/i.test(changedPath)) {
      pendingNonMarkdown = true;
    }
    if (paused || !initialized) {
      pendingReloadPath = changedPath;
      return;
    }
    if (timer !== undefined) clearTimeout(timer);
    pendingTimerPath = changedPath;
    timer = setTimeout(() => {
      timer = undefined;
      pendingTimerPath = undefined;
      const forceFull = pendingNonMarkdown;
      pendingNonMarkdown = false;
      void reload(changedPath, forceFull);
    }, debounceMs);
  };

  let watcher: { close(): Promise<void> } | undefined;
  const watcherReady = chokidarPromise
    .then(
      ({ watch }) =>
        new Promise<void>((resolveReady) => {
          if (closed) {
            resolveReady();
            return;
          }
          const instance = watch(watchTargets, {
            ignoreInitial: true,
            ignored: IGNORED_PATTERN,
          });
          instance.on("add", scheduleReload);
          instance.on("change", scheduleReload);
          instance.on("unlink", scheduleReload);
          instance.once("ready", () => resolveReady());
          instance.on("error", (error) => {
            options.onError?.(error);
            resolveReady();
          });
          watcher = instance;
        }),
    )
    .catch((error) => {
      options.onError?.(error);
    });

  try {
    current = await loadAgent(agentRoot, {
      appRoot: options.appRoot,
      developmentExtensions: options.developmentExtensions,
    });
  } catch (error) {
    closed = true;
    await watcherReady;
    await watcher?.close();
    throw error;
  }
  releaseCurrent = holdSessionAgent(current);
  inflight = Promise.resolve(current);
  await watcherReady;
  initialized = true;
  if (pendingReloadPath !== undefined && !paused && !closed) {
    const path = pendingReloadPath;
    pendingReloadPath = undefined;
    scheduleReload(path);
  }

  return {
    get agent() {
      return current;
    },
    get generation() {
      return generation;
    },
    pause() {
      paused = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
        if (pendingTimerPath !== undefined) {
          pendingReloadPath = pendingTimerPath;
          pendingTimerPath = undefined;
        }
      }
    },
    async resume() {
      paused = false;
      if (pendingReloadPath !== undefined) {
        const path = pendingReloadPath;
        const forceFull = pendingNonMarkdown;
        pendingReloadPath = undefined;
        pendingNonMarkdown = false;
        await reload(path, forceFull);
      }
    },
    reload: (changedPath?: string) => reload(changedPath, true),
    async close() {
      if (closed) return;
      closed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      await watcherReady;
      await watcher?.close();
      await inflight.catch(() => {});
      releaseCurrent();
    },
  };
}
