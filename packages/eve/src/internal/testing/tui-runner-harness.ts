import { setTimeout as sleep } from "node:timers/promises";

import type { CommandLifecycle } from "#cli/shutdown.js";

import { EveTUIRunner, type EveTUIRunnerOptions } from "#cli/dev/tui/runner.js";
import { TerminalRenderer } from "#cli/dev/tui/terminal-renderer.js";
import { MockScreen, MockUserInput } from "#cli/dev/tui/test/mock-terminal.js";

type TerminalRendererConfig = Omit<
  NonNullable<ConstructorParameters<typeof TerminalRenderer>[0]>,
  "input" | "output" | "unicode"
>;

export interface StartTuiRunnerOptions {
  readonly columns?: number;
  readonly rows?: number;
  readonly idleTimeoutMs?: number;
  readonly renderer?: TerminalRendererConfig;
  readonly runner: Omit<EveTUIRunnerOptions, "lifecycle" | "renderer">;
}

export interface StartedTuiRunner {
  readonly input: MockUserInput;
  readonly renderer: TerminalRenderer;
  readonly runPromise: Promise<void>;
  readonly screen: MockScreen;
  stop(): Promise<void>;
}

export async function startTuiRunner(options: StartTuiRunnerOptions): Promise<StartedTuiRunner> {
  const screen = new MockScreen({
    columns: options.columns ?? 100,
    rows: options.rows ?? 40,
  });
  const input = new MockUserInput();
  const renderer = new TerminalRenderer({
    ...options.renderer,
    input,
    output: screen,
    unicode: true,
  });
  const controller = new AbortController();
  const stopped = Promise.withResolvers<NodeJS.Signals | undefined>();
  const lifecycle: CommandLifecycle = {
    dispose() {},
    requestStop() {
      if (controller.signal.aborted) return;
      controller.abort();
      stopped.resolve(undefined);
    },
    signal: controller.signal,
    stopped: stopped.promise,
  };
  const runner = new EveTUIRunner({
    ...options.runner,
    lifecycle,
    renderer,
  });
  const runPromise = runner.run().catch((error: unknown) => {
    if (error instanceof Error && error.message === "Interrupted") {
      return;
    }
    throw error;
  });

  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopPromise ??= (async () => {
      lifecycle.requestStop();
      renderer.shutdown();
      await runPromise.catch(() => {});
    })();
    return stopPromise;
  };

  try {
    await Promise.race([
      screen.waitForIdlePrompt(options.idleTimeoutMs ?? 5_000),
      runPromise.then(() => {
        throw new Error("TUI runner exited before reaching the idle prompt.");
      }),
    ]);
  } catch (error) {
    await stop();
    throw error;
  }

  return { input, renderer, runPromise, screen, stop };
}

export async function waitForScreenCondition(
  screen: MockScreen,
  predicate: () => boolean,
  options: { readonly label: string; readonly timeoutMs?: number },
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 5_000);
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for: ${options.label}\n\nScreen:\n${screen.snapshot()}`);
}
