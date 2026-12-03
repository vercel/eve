import type { PortableToolContext } from "#execution/portable-tools/types.js";
import type { ToolAnswer, ToolQuestion } from "#public/tools/index.js";
import { askQuestionBody } from "#tools/provided/ask-question-body.js";
import type { AskQuestionInput, AskQuestionOutput } from "#tools/provided/ask-question.js";
import { sleepBody } from "#tools/provided/sleep-body.js";
import type { SleepToolInput, SleepToolOutput } from "#tools/provided/sleep.js";

const BASH_POLL_INTERVALS_MS = [500, 1_000, 2_000, 5_000] as const;
const MAX_BASH_TASK_MS = 30 * 60_000;
const BASH_TASK_TIMEOUT_MESSAGE = "Command timed out after 30 minutes and was killed.";

export async function runPortableSleep(
  input: SleepToolInput,
  ctx: PortableToolContext,
): Promise<SleepToolOutput> {
  return await sleepBody(input, {
    abortSignal: ctx.signal,
    sleep: (ms) => ctx.sleep(ms),
  });
}

export async function runPortableAskQuestion(
  input: AskQuestionInput,
  ctx: PortableToolContext,
): Promise<AskQuestionOutput> {
  return await askQuestionBody(input, {
    ask: (question: ToolQuestion) => ctx.ask(question) as Promise<ToolAnswer>,
  });
}

export type PortableBashPollResult<TResult> =
  | { readonly status: "completed"; readonly result: TResult }
  | { readonly status: "running"; readonly atMs: number };

export interface PortableBashJobDeps<THandoff, TResult> {
  poll(handoff: THandoff): Promise<PortableBashPollResult<TResult>>;
  timeout(handoff: THandoff, message: string): Promise<TResult>;
  cancel(handoff: THandoff): Promise<void>;
}

export async function runPortableBashJob<THandoff, TResult>(
  handoff: THandoff,
  ctx: PortableToolContext,
  deps: PortableBashJobDeps<THandoff, TResult>,
): Promise<TResult> {
  let startedAtMs: number | undefined;
  let attempt = 0;
  while (!ctx.signal?.aborted) {
    const polled = await ctx.step(`poll-${attempt}`, () => deps.poll(handoff));
    if (polled.status === "completed") {
      return polled.result;
    }
    if (ctx.signal?.aborted) break;
    startedAtMs ??= polled.atMs;
    if (polled.atMs - startedAtMs >= MAX_BASH_TASK_MS) {
      return await ctx.step("timeout", () => deps.timeout(handoff, BASH_TASK_TIMEOUT_MESSAGE));
    }
    const delayMs = BASH_POLL_INTERVALS_MS[Math.min(attempt, BASH_POLL_INTERVALS_MS.length - 1)]!;
    attempt += 1;
    await ctx.sleep(delayMs);
  }
  await ctx.step("cancel", () => deps.cancel(handoff));
  throw ctx.signal?.reason ?? new Error("Bash job task cancelled.");
}

export interface PortableAgentRouterInput {
  readonly message: string;
}

export interface PortableAgentRouterDeps {
  chooseTarget(message: string): Promise<string>;
}

export async function runPortableAgentRouter(
  input: PortableAgentRouterInput,
  ctx: PortableToolContext,
  deps: PortableAgentRouterDeps,
): Promise<unknown> {
  const target = await ctx.step("choose-target", () => deps.chooseTarget(input.message));
  const response = await ctx.agent<{ readonly reply?: unknown; readonly status?: string }>({
    target,
    input: input.message,
  });
  if (response?.status === "failed") {
    throw new Error(`Agent "${target}" failed to handle the task.`);
  }
  return response?.reply ?? null;
}

export interface PortableBuiltInDispatcherDeps<TBashHandoff = unknown, TBashResult = unknown> {
  readonly bash?: PortableBashJobDeps<TBashHandoff, TBashResult>;
  readonly agentRouter?: PortableAgentRouterDeps;
}

export type PortableBuiltInHandler = (input: unknown, ctx: PortableToolContext) => Promise<unknown>;

export function resolvePortableBuiltInHandler(
  toolName: string,
  deps: PortableBuiltInDispatcherDeps = {},
): PortableBuiltInHandler | undefined {
  switch (toolName) {
    case "sleep":
      return (input, ctx) => runPortableSleep(input as SleepToolInput, ctx);
    case "ask_question":
      return (input, ctx) => runPortableAskQuestion(input as AskQuestionInput, ctx);
    case "bash":
      return deps.bash === undefined
        ? undefined
        : (input, ctx) => runPortableBashJob(input, ctx, deps.bash!);
    case "agent":
      return deps.agentRouter === undefined
        ? undefined
        : (input, ctx) =>
            runPortableAgentRouter(input as PortableAgentRouterInput, ctx, deps.agentRouter!);
    default:
      return undefined;
  }
}
