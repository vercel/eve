import { watch } from "#compiled/chokidar/index.js";
import { loadAgent, type LoadAgentOptions } from "#embed/load-agent.js";
import { NeedsBuildError } from "#embed/needs-build-error.js";
import { holdSessionAgent, type SessionAgent } from "#runtime/sessions/session-agent.js";

export interface WatchAgentReloadEvent {
  readonly agent: SessionAgent;
  readonly changedPath?: string;
  readonly generation: number;
}

export interface WatchAgentOptions extends Omit<LoadAgentOptions, "cacheBust" | "version"> {
  readonly debounceMs?: number;
  readonly onReload?: (event: WatchAgentReloadEvent) => void;
  readonly onNeedsBuild?: (error: NeedsBuildError, changedPath?: string) => void;
  readonly onError?: (error: unknown, changedPath?: string) => void;
}

export interface WatchedAgent {
  readonly agent: SessionAgent;
  readonly generation: number;
  reload(changedPath?: string): Promise<SessionAgent>;
  close(): Promise<void>;
}

const DEFAULT_DEBOUNCE_MS = 75;
const IGNORED_PATTERN = /(^|[/\\])(\.git|\.eve|node_modules)([/\\]|$)/;

export async function watchAgent(
  agentRoot: string,
  options: WatchAgentOptions = {},
): Promise<WatchedAgent> {
  let generation = 0;
  let current = await loadAgent(agentRoot, {
    appRoot: options.appRoot,
    developmentExtensions: options.developmentExtensions,
    extraSubagents: options.extraSubagents,
    sandbox: options.sandbox,
    version: "0",
  });
  let releaseCurrent = holdSessionAgent(current);
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: Promise<SessionAgent> = Promise.resolve(current);

  const reload = async (changedPath?: string): Promise<SessionAgent> => {
    const run = async (): Promise<SessionAgent> => {
      if (closed) return current;
      const nextGeneration = generation + 1;
      const token = `${nextGeneration}-${Date.now()}`;
      try {
        const next = await loadAgent(agentRoot, {
          appRoot: options.appRoot,
          cacheBust: token,
          developmentExtensions: options.developmentExtensions,
          extraSubagents: options.extraSubagents,
          sandbox: options.sandbox,
          version: String(nextGeneration),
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
        if (error instanceof NeedsBuildError) {
          options.onNeedsBuild?.(error, changedPath);
        } else {
          options.onError?.(error, changedPath);
        }
        return current;
      }
    };
    inflight = inflight.then(run, run);
    return await inflight;
  };

  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const watcher = watch(agentRoot, {
    ignoreInitial: true,
    ignored: IGNORED_PATTERN,
  });

  const scheduleReload = (changedPath: string) => {
    if (closed) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void reload(changedPath);
    }, debounceMs);
  };

  watcher.on("add", scheduleReload);
  watcher.on("change", scheduleReload);
  watcher.on("unlink", scheduleReload);

  return {
    get agent() {
      return current;
    },
    get generation() {
      return generation;
    },
    reload,
    async close() {
      if (closed) return;
      closed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      await watcher.close();
      await inflight.catch(() => {});
      releaseCurrent();
    },
  };
}
