import {
  advanceToolRun,
  applyToolWakeEvent,
  createInitialToolJournal,
} from "#execution/portable-tools/advance.js";
import type {
  AdvanceToolRunResult,
  PortableToolHandler,
  PortableToolJournal,
  PortableToolWakeEvent,
} from "#execution/portable-tools/types.js";

export interface PortableToolWorkflowDriver {
  runActivationStep<TOutput>(
    fn: () => Promise<AdvanceToolRunResult<TOutput>>,
  ): Promise<AdvanceToolRunResult<TOutput>>;
  sleepUntil(wakeAt: number): Promise<void>;
  awaitHook(token: string): Promise<unknown>;
  awaitAsk(request: unknown): Promise<unknown>;
  awaitAgent(request: unknown): Promise<unknown>;
}

export async function runPortableToolOnWorkflow<TInput, TOutput>(options: {
  readonly driver: PortableToolWorkflowDriver;
  readonly handler: PortableToolHandler<TInput, TOutput>;
  readonly input: TInput;
  readonly now?: () => number;
}): Promise<TOutput> {
  let currentInput = options.input;
  let journal: PortableToolJournal = createInitialToolJournal();

  for (;;) {
    const result = await options.driver.runActivationStep(() =>
      advanceToolRun({
        handler: options.handler,
        input: currentInput,
        journal,
        now: options.now,
      }),
    );

    if (result.kind === "done") return result.output;
    if (result.kind === "failed") throw result.error;
    if (result.kind === "continue-as-new") {
      currentInput = result.nextInput as TInput;
      journal = result.journal;
      continue;
    }

    journal = result.journal;
    const event = await resolveWait(options.driver, result.wait);
    journal = applyToolWakeEvent(journal, event);
  }
}

async function resolveWait(
  driver: PortableToolWorkflowDriver,
  wait: Extract<AdvanceToolRunResult<unknown>, { kind: "suspend" }>["wait"],
): Promise<PortableToolWakeEvent> {
  switch (wait.kind) {
    case "sleep":
      await driver.sleepUntil(wait.wakeAt);
      return { kind: "sleep.fired", key: wait.key };
    case "retry-step":
      await driver.sleepUntil(wait.wakeAt);
      return { kind: "retry.fired", key: wait.key, attempt: wait.attempt };
    case "hook":
      return { kind: "hook.received", key: wait.key, payload: await driver.awaitHook(wait.token) };
    case "ask":
      return { kind: "ask.answered", key: wait.key, answer: await driver.awaitAsk(wait.request) };
    case "agent":
      return {
        kind: "agent.completed",
        key: wait.key,
        output: await driver.awaitAgent(wait.request),
      };
  }
}
