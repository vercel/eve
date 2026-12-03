import type { ModelMessage, ToolSet, TypedToolCall } from "ai";

import { once } from "#definitions/definition.js";
import { harnessContext } from "#definitions/harness/context.js";
import { sessionHarness } from "#definitions/harness/stack.js";
import { stepCatalog, stepDraft } from "#definitions/step.js";
import { workingTaskIds } from "#execution/tasks/model-step.js";
import { executeInlineCalls } from "#harness/call-executor.js";
import { askStepApprovals, humanInputContext, stopForSignIn } from "#harness/hitl/index.js";
import { resolveInlineAuthorizationInterrupt } from "#harness/inline-tool-authorization.js";
import { createFrameworkUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import { requestCalls } from "#harness/session-machine/calls.js";
import { completeParts } from "#harness/session-machine/content.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { setNextState } from "#harness/session-machine/transitions.js";
import { failTurn, type Step } from "#harness/step/context.js";
import { park } from "#harness/step/park.js";
import type { HarnessStepResult } from "#harness/step-hooks.js";
import type { StepResult } from "#harness/types.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import type { CallRow } from "#protocol/session-projection/tables.js";
import type {
  HarnessAction,
  HarnessLastStep,
  HarnessNextCall,
  HarnessNextContext,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";

const MAX_HARNESS_NEXT_STEPS = 25;

export interface RunNextInput {
  readonly reason: "input" | "model" | "call" | "tasks";
  readonly defaultAction: () => HarnessAction;
  readonly lastStep?: () => HarnessLastStep;
  readonly modelResult?: HarnessStepResult;
  readonly modelTextEmitted?: boolean;
  readonly runModel?: () => Promise<StepResult>;
  readonly settle: (input: {
    readonly result?: HarnessStepResult;
    readonly stepOutput: string | null;
  }) => Promise<StepResult>;
  readonly abortSignal?: AbortSignal;
}

export async function runNextStage(step: Step, input: RunNextInput): Promise<StepResult> {
  const stack = await sessionHarness(step.ctx);
  const nextLayers = stack.layers.flatMap((layer, index) =>
    typeof layer.definition.next === "function"
      ? [{ fn: layer.definition.next, key: `${layer.label}:${index}` }]
      : [],
  );
  const workingTasks = workingTaskIds(step.session);

  if (nextLayers.length === 0) {
    return await applyBuiltInAction(step, input.defaultAction(), workingTasks, input);
  }

  const currentState = step.view().turn.next ?? {
    continuations: {},
    steps: 0,
    tags: {},
  };
  const view = step.view().projection.view;
  const turnId = activeTurnIdOf(step.view().projection);
  const turnStart = turnId === undefined ? undefined : view.turns[turnId]?.introducedAt;
  const calls = settledTurnCalls(view.calls, turnStart, currentState.tags);
  const lastStep = input.lastStep?.();

  const loadDraft = once(() => stepDraft(step));
  const baseCtx = harnessContext(step.ctx, {
    history: step.session.history,
    system: async () => await (await loadDraft()).system(),
    tools: async () => await (await loadDraft()).tools(),
    view,
  });

  const incremented = new Set<string>();
  const runLayer = (index: number): (() => Promise<HarnessAction>) =>
    once(async () => {
      const layer = nextLayers[index];
      if (layer === undefined) return input.defaultAction();
      let belowAction: HarnessAction | undefined;
      const below = once(async () => {
        belowAction = await runLayer(index + 1)();
        return belowAction;
      });
      const ctx: HarnessNextContext = {
        ...baseCtx,
        calls,
        continuations: currentState.continuations[layer.key] ?? 0,
        lastStep,
        reason: input.reason,
        workingTasks,
      };
      const chosen = await layer.fn(ctx, below);
      if (
        belowAction !== undefined &&
        "settle" in belowAction &&
        ("model" in chosen || "call" in chosen)
      ) {
        incremented.add(layer.key);
      }
      return chosen;
    });

  const action = validateAction(await runLayer(0)());
  const nextContinuations: Record<string, number> = { ...currentState.continuations };
  for (const key of incremented) {
    nextContinuations[key] = (nextContinuations[key] ?? 0) + 1;
  }

  const saveNextState = async (patch: {
    readonly lastReason?: "call";
    readonly steps?: number;
    readonly tags?: Readonly<Record<string, string>>;
  }) => {
    await step.apply(
      setNextState(step.view(), {
        continuations: nextContinuations,
        ...(patch.lastReason !== undefined && { lastReason: patch.lastReason }),
        steps: patch.steps ?? currentState.steps,
        tags: patch.tags ?? currentState.tags,
      }),
    );
  };

  if ("fail" in action) {
    const message = typeof action.fail === "string" ? action.fail : action.fail.message;
    return failTurn(step, new Error(message), "HARNESS_FAILED");
  }

  if ("wait" in action) {
    if (workingTasks.length === 0) {
      return failTurn(
        step,
        new Error('Harness "next" returned `{ wait: "tasks" }` with no running background tasks.'),
        "HARNESS_FAILED",
      );
    }
    await saveNextState({});
    return { held: { kind: "tasks", taskIds: workingTasks }, next: null, session: step.session };
  }

  if ("settle" in action) {
    const text = typeof action.settle === "string" ? action.settle : action.settle.text;
    if (text !== undefined && text.length > 0 && !input.modelTextEmitted && turnId !== undefined) {
      const partId = `harness_reply_${turnId}_${step.position().sequence}`;
      await step.publish(
        completeParts([{ kind: "text", partId, phase: "reply", value: text }], { turnId }),
      );
      step.session = changeHistory(step.session, {
        extend: [...step.session.history, { content: text, role: "assistant" }],
      });
    }
    return await input.settle({ result: input.modelResult, stepOutput: text ?? null });
  }

  const nextSteps = currentState.steps + 1;
  if (nextSteps > MAX_HARNESS_NEXT_STEPS) {
    return failTurn(
      step,
      new Error(
        `Harness "next" exceeded the maximum of ${MAX_HARNESS_NEXT_STEPS} loop steps in one turn.`,
      ),
      "HARNESS_LOOP_LIMIT",
    );
  }

  if ("model" in action) {
    appendModelMessage(step, action.model === true ? undefined : action.model.message);
    await saveNextState({ steps: nextSteps });
    if (input.runModel !== undefined) return await input.runModel();
    return { next: step.runStep, session: step.session };
  }

  return await executeHarnessCalls(step, action.call, {
    abortSignal: input.abortSignal ?? step.config.abortSignal,
    nextSteps,
    saveNextState,
    tags: currentState.tags,
    turnId: turnId ?? "turn",
  });
}

async function applyBuiltInAction(
  step: Step,
  action: HarnessAction,
  workingTasks: readonly string[],
  input: RunNextInput,
): Promise<StepResult> {
  if ("wait" in action) {
    return { held: { kind: "tasks", taskIds: workingTasks }, next: null, session: step.session };
  }
  if ("settle" in action) {
    const text = typeof action.settle === "string" ? action.settle : action.settle.text;
    return await input.settle({ result: input.modelResult, stepOutput: text ?? null });
  }
  if ("model" in action) {
    appendModelMessage(step, action.model === true ? undefined : action.model.message);
    if (input.runModel !== undefined) return await input.runModel();
    return { next: step.runStep, session: step.session };
  }
  throw new Error("Built-in turn action must be model, settle, or wait.");
}

function appendModelMessage(step: Step, message: string | ModelMessage | undefined): void {
  if (message === undefined) return;
  const appended: HarnessModelMessage =
    typeof message === "string"
      ? createFrameworkUserMessage("execution.retry", message)
      : (message as HarnessModelMessage);
  step.session = changeHistory(step.session, { extend: [...step.session.history, appended] });
}

async function executeHarnessCalls(
  step: Step,
  requested: readonly { readonly tool: string; readonly input?: unknown; readonly tag?: string }[],
  options: {
    readonly abortSignal?: AbortSignal;
    readonly nextSteps: number;
    readonly saveNextState: (patch: {
      readonly lastReason?: "call";
      readonly steps?: number;
      readonly tags?: Readonly<Record<string, string>>;
    }) => Promise<void>;
    readonly tags: Readonly<Record<string, string>>;
    readonly turnId: string;
  },
): Promise<StepResult> {
  if (requested.length === 0) {
    return failTurn(
      step,
      new Error('Harness "next" returned `{ call: [] }` with no tool calls.'),
      "HARNESS_FAILED",
    );
  }

  const catalog = await stepCatalog(step);
  const nextTags: Record<string, string> = { ...options.tags };
  const toolCalls: TypedToolCall<ToolSet>[] = [];

  for (const [index, entry] of requested.entries()) {
    const resolved = catalog.resolve({ input: entry.input ?? {}, toolName: entry.tool });
    if (resolved === undefined) {
      return failTurn(
        step,
        new Error(
          `Harness "next" requested tool "${entry.tool}", which is not in this step's catalog.`,
        ),
        "HARNESS_FAILED",
      );
    }
    const callId = `harness_${options.turnId}_${options.nextSteps}_${index}`;
    if (entry.tag !== undefined) nextTags[callId] = entry.tag;
    toolCalls.push({
      input: resolved.call.input,
      toolCallId: callId,
      toolName: resolved.call.toolName,
      type: "tool-call",
    } as TypedToolCall<ToolSet>);
  }

  await step.publish(
    requestCalls(
      toolCalls.map((call) => ({
        action: {
          callId: call.toolCallId,
          input: call.input as JsonObject,
          kind: "tool-call" as const,
          toolName: call.toolName,
        },
        owner: { turnId: options.turnId },
      })),
    ),
  );

  const inline = await executeInlineCalls({
    abortSignal: options.abortSignal,
    approvalMemory: humanInputContext(step).approvalMemory,
    beforeExecute: () => {},
    excludedCallIds: new Set(),
    messages: step.session.history,
    publish: step.publish,
    telemetry: undefined,
    toolCalls,
    tools: catalog,
  });

  const authorizationInterrupt = resolveInlineAuthorizationInterrupt({ signIns: inline.signIns });
  const assistantMessage: ModelMessage = { content: [...toolCalls], role: "assistant" };
  const responseMessages: ModelMessage[] =
    inline.parts.length > 0
      ? [assistantMessage, { content: [...inline.parts], role: "tool" }]
      : [assistantMessage];

  await options.saveNextState({
    lastReason: "call",
    steps: options.nextSteps,
    tags: nextTags,
  });

  if (inline.approvals.length > 0 || authorizationInterrupt !== undefined) {
    const { sequence, stepIndex, turnId } = step.position();
    const parked = {
      event: { sequence, stepIndex, turnId },
      messages: responseMessages,
      tasks: [],
    };
    if (inline.approvals.length > 0) {
      await askStepApprovals(step, { ...parked, requests: inline.approvals, tools: catalog });
    }
    if (authorizationInterrupt !== undefined) return stopForSignIn(step, authorizationInterrupt);
    return park(step);
  }

  step.session = changeHistory(step.session, {
    extend: [...step.session.history, ...responseMessages],
  });
  return { next: step.runStep, session: step.session };
}

function settledTurnCalls(
  calls: Readonly<Record<string, CallRow>>,
  turnStart: number | undefined,
  tags: Readonly<Record<string, string>>,
): readonly HarnessNextCall[] {
  if (turnStart === undefined) return [];
  const result: HarnessNextCall[] = [];
  for (const row of Object.values(calls)) {
    if (row.introducedAt < turnStart || row.status !== "settled") continue;
    const status =
      row.outcome === "completed"
        ? "completed"
        : row.outcome === "rejected"
          ? "denied"
          : row.outcome === "interrupted" || row.outcome === "abandoned"
            ? "cancelled"
            : "failed";
    const tag = tags[row.callId];
    result.push({
      callId: row.callId,
      ...(row.error !== undefined && { error: row.error.message }),
      input: row.input,
      ...(row.output !== undefined && { output: row.output }),
      status,
      ...(tag !== undefined && { tag }),
      tool: row.capability.name,
    });
  }
  return result;
}

function validateAction(action: unknown): HarnessAction {
  if (typeof action !== "object" || action === null) {
    throw new Error(
      'Harness "next" must return an action object (`model`, `call`, `settle`, `fail`, or `wait`).',
    );
  }
  const keys = ["model", "call", "settle", "fail", "wait"].filter((key) => key in action);
  if (keys.length !== 1) {
    throw new Error(
      `Harness "next" must return an action with exactly one key (model, call, settle, fail, or wait); got ${keys.join(", ") || "none"}.`,
    );
  }
  return action as HarnessAction;
}
