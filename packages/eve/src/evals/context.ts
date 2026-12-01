import { EvalSessionManager } from "#evals/session-manager.js";
import { AssertionCollector } from "#evals/assertions/collector.js";
import { createScopedAssertions } from "#evals/assertions/scoped.js";
import { outputOf } from "#evals/output.js";
import { buildJudgeContext } from "#evals/judge.js";
import { EvalRequirementFailed, EvalSkipped } from "#evals/control-flow.js";
import type { EveEvalContext, EveEvalJudgeConfig, EveEvalTargetHandle } from "#evals/types.js";

export function createEvalContext(deps: {
  readonly setupContext?: unknown;
  readonly manager: EvalSessionManager;
  readonly collector: AssertionCollector;
  readonly target: EveEvalTargetHandle;
  readonly signal: AbortSignal;
  readonly judge: EveEvalJudgeConfig | undefined;
  readonly log: (message: string) => void;
}): { readonly context: EveEvalContext; readonly collector: AssertionCollector } {
  const collector = deps.collector;
  const judge = buildJudgeContext({
    collector,
    getReply: () => deps.manager.lastTurnSession()?.lastTurn?.reply ?? null,
    getInput: () => deps.manager.lastTurnSession()?.lastInput ?? "",
    judge: deps.judge,
    signal: deps.signal,
  });

  const context: EveEvalContext = {
    session: (options) => deps.manager.session(options),
    send: (message, options) => deps.manager.send(message, options),

    context: deps.setupContext,
    abortSignal: deps.signal,
    target: deps.target,
    log: deps.log,
    sleep: (ms) => sleep(ms, deps.signal),
    ...createScopedAssertions(collector, {
      timing: "final",
      select: (result) => ({ ...result, output: outputOf(result) }),
    }),

    check: (value, assertion) => collector.check(value, assertion),
    score: (evaluation) => collector.recordScore(evaluation),
    require: async (value, assertion) => {
      if (!(await collector.require(value, assertion))) throw new EvalRequirementFailed();
      return value;
    },
    skip: (reason) => {
      if (reason.trim().length === 0) throw new Error("skip() requires a non-empty reason.");
      if (collector.hasEntries || deps.manager.hasActivity()) {
        throw new Error(
          "skip() must be called before creating sessions, sending messages, or recording assertions.",
        );
      }
      throw new EvalSkipped(reason);
    },

    judge,
  };

  return { context, collector };
}

function sleep(ms = 1_000, signal?: AbortSignal): Promise<void> {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new Error("sleep() duration must be a non-negative finite number.");
  }

  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timeout);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
