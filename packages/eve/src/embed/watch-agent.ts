import { isAbsolute, relative, resolve } from "node:path";

import { loadAgent, type LoadAgentOptions } from "#embed/load-agent.js";
import { collectBundledSourceModules } from "#internal/bundler/source-module-recorder.js";
import { holdSessionAgent, type SessionAgent } from "#execution/session/session-agent.js";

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
  const chokidarPromise = import("chokidar");
  const resolvedAgentRoot = resolve(agentRoot);
  // Local modules the agent bundles from outside agentRoot, such as code shared with a web app.
  const outsideSourceModules = (sourceModules: ReadonlySet<string>): Set<string> => {
    const outside = new Set<string>();
    for (const path of sourceModules) {
      const fromRoot = relative(resolvedAgentRoot, path);
      const insideAgentRoot = !fromRoot.startsWith("..") && !isAbsolute(fromRoot);
      if (!insideAgentRoot && !IGNORED_PATTERN.test(path)) outside.add(path);
    }
    return outside;
  };
  let generation = 0;
  const initial = await collectBundledSourceModules(() =>
    loadAgent(agentRoot, {
      appRoot: options.appRoot,
      developmentExtensions: options.developmentExtensions,
    }),
  );
  let current = initial.value;
  let watchedSourceModules = outsideSourceModules(initial.sourceModules);
  let updateWatchedSourceModules: ((next: Set<string>) => void) | undefined;
  let releaseCurrent = holdSessionAgent(current);
  let closed = false;
  let paused = false;
  let pendingReloadPath: string | undefined;
  let pendingTimerPath: string | undefined;
  let pendingNonMarkdown = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: Promise<SessionAgent> = Promise.resolve(current);

  const cancelScheduledReload = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    pendingTimerPath = undefined;
    pendingReloadPath = undefined;
    pendingNonMarkdown = false;
  };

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
        const loaded = await collectBundledSourceModules(() =>
          loadAgent(agentRoot, {
            appRoot: options.appRoot,
            cacheBust: token,
            developmentExtensions: options.developmentExtensions,
            ...(isMarkdownAsset && { previous: current }),
          }),
        );
        const next = loaded.value;
        if (closed) return current;
        if (!isMarkdownAsset)
          updateWatchedSourceModules?.(outsideSourceModules(loaded.sourceModules));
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
  const extraWatchPaths = new Set((options.extraWatchPaths ?? []).map((path) => resolve(path)));
  const watchTargets = [
    agentRoot,
    ...(options.extraWatchPaths ?? []),
    ...[...watchedSourceModules].filter((path) => !extraWatchPaths.has(path)),
  ];
  const scheduleReload = (changedPath: string) => {
    if (closed) return;
    if (!/\.(md|mdx)$/i.test(changedPath)) {
      pendingNonMarkdown = true;
    }
    if (paused) {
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
          updateWatchedSourceModules = (nextSourceModules) => {
            const added = [...nextSourceModules].filter(
              (path) => !watchedSourceModules.has(path) && !extraWatchPaths.has(path),
            );
            const removed = [...watchedSourceModules].filter(
              (path) => !nextSourceModules.has(path) && !extraWatchPaths.has(path),
            );
            watchedSourceModules = nextSourceModules;
            if (removed.length > 0) instance.unwatch(removed);
            if (added.length > 0) instance.add(added);
          };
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
  await watcherReady;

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
    reload: (changedPath?: string) => {
      cancelScheduledReload();
      return reload(changedPath, true);
    },
    async close() {
      if (closed) return;
      closed = true;
      cancelScheduledReload();
      await watcherReady;
      await watcher?.close();
      await inflight.catch(() => {});
      releaseCurrent();
    },
  };
}
