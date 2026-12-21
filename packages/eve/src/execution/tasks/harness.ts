import { commitAfterTurnCall, createStickyState } from "#execution/catalog/sticky-state.js";
import {
  continuationsOfKind,
  findContinuation,
  replaceContinuation,
  settleContinuationCall,
  type ContinuationDriver,
  type SettledTaskWaitEntry,
} from "#execution/core/continuation-driver.js";
import { parkSession, type SessionStore } from "#execution/core/step-session.js";
import { FRAMEWORK_TOOL, withRegistration } from "#execution/core/tool-registration.js";
import {
  FINAL_REPLY_TASK_SYSTEM_BLOCK,
  renderTaskCancelResult,
  renderTasksNote,
  renderTaskWaitResult,
  renderUnknownCancelTaskError,
  TASK_SYSTEM_BLOCK,
} from "#execution/tasks/render.js";
import { taskRequestKindsFor } from "#protocol/session-projection/task-requests.js";
import { anchorToTurn, createFrameworkUserMessage } from "#harness/messages.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { earliestWakeAt, type ToolContinuation } from "#kernel/continuation.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { TASK_WAIT_DEFAULT_TIMEOUT_MS, type AwaitingTask } from "#protocol/task-calls.js";
import {
  TASK_CANCEL_TOOL_NAME,
  TASK_WAIT_TOOL_NAME,
  UNKNOWN_TASK_CODE,
} from "#protocol/task-tools.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";
import {
  defineHarness,
  type Harness,
  type HarnessTasksSnapshot,
} from "#shared/harness-definition.js";
import { defineTool, type DynamicToolEntry } from "#tools/definition.js";
import { taskCancelTool } from "#tools/provided/task-cancel.js";
import { taskWaitTool } from "#tools/provided/task-wait.js";

const DEFAULT_STICKY_STATE_KEY = "eve/tasks-offered";
const DETACHED_TASK_CONTROL_KIND = "detached-task-control";

function workingDetachedOf(store: SessionStore): readonly ToolContinuation[] {
  return (store.view().turn.detached ?? []).filter(
    (entry) => entry.task?.status !== "idle" && entry.task?.status !== "cancelled",
  );
}

function readSettledResults(
  state: Record<string, unknown> | undefined,
): readonly SettledTaskWaitEntry[] {
  if (!state || !Array.isArray(state.settledResults)) return [];
  return state.settledResults.filter(
    (entry): entry is SettledTaskWaitEntry =>
      isObject(entry) &&
      typeof entry.id === "string" &&
      typeof entry.block === "string" &&
      (entry.status === "completed" || entry.status === "failed"),
  );
}

function partitionWorkingTasks(
  store: SessionStore,
  active: readonly ToolContinuation[],
): { readonly awaiting: readonly AwaitingTask[]; readonly working: readonly string[] } {
  const view = store.view().projection.view;
  const ids = active.map((entry) => entry.task?.taskId ?? entry.callId);
  const kinds = taskRequestKindsFor(view, ids);
  const awaiting: AwaitingTask[] = [];
  const working: string[] = [];
  for (const id of ids) {
    const waitingOn = kinds.get(id);
    if (waitingOn !== undefined && waitingOn.length > 0) awaiting.push({ id, waitingOn });
    else working.push(id);
  }
  return { awaiting, working };
}

function appendSettledBlocks(
  store: SessionStore,
  settledResults: readonly SettledTaskWaitEntry[],
): void {
  if (settledResults.length === 0) return;
  const turnId = activeTurnIdOf(store.view().projection);
  const message = createFrameworkUserMessage(
    "task.result",
    settledResults.map((entry) => entry.block).join("\n"),
  );
  store.setSession(
    changeHistory(store.session(), {
      append: [turnId === undefined ? message : anchorToTurn(message, turnId)],
    }),
  );
}

function createDetachedTaskControlDriver(now: () => number): ContinuationDriver {
  return {
    async cancel(rt, store, callId) {
      const current = findContinuation(store, callId, DETACHED_TASK_CONTROL_KIND);
      const state = current && isObject(current.state) ? current.state : undefined;
      const toolName = typeof state?.toolName === "string" ? state.toolName : TASK_WAIT_TOOL_NAME;
      if (toolName !== TASK_WAIT_TOOL_NAME) {
        await settleContinuationCall(rt, store, callId, toolName, {
          type: "text",
          value: "The task cancel call was interrupted.",
        });
        return;
      }
      const active = workingDetachedOf(store);
      const settledResults = readSettledResults(state);
      const { awaiting, working } = partitionWorkingTasks(store, active);
      const startedAtMs = typeof state?.startedAtMs === "number" ? state.startedAtMs : now();
      const waitedMs = Math.max(0, now() - startedAtMs);
      const text =
        settledResults.length > 0 || active.length === 0
          ? renderTaskWaitResult(
              {
                awaiting,
                settled: settledResults.map(({ id, status }) => ({ id, status })),
                status: "settled",
                working,
              },
              waitedMs,
            )
          : renderTaskWaitResult({ awaiting, status: "interrupt", working }, waitedMs);
      await settleContinuationCall(
        rt,
        store,
        callId,
        toolName,
        { type: "text", value: text },
        undefined,
        {
          callId,
          kind: "tool-result",
          output: text,
          toolName,
        },
      );
      appendSettledBlocks(store, settledResults);
    },
    inspect: (_rt, store) => continuationsOfKind(store, DETACHED_TASK_CONTROL_KIND),
    kind: DETACHED_TASK_CONTROL_KIND,
    async resume(rt, store, callId) {
      const current = findContinuation(store, callId, DETACHED_TASK_CONTROL_KIND);
      const state = current && isObject(current.state) ? current.state : undefined;
      const toolName = typeof state?.toolName === "string" ? state.toolName : undefined;
      const cont = () => ({ outcome: { kind: "continue" as const }, session: store.session() });
      if (!current || !state || !toolName) return cont();
      const done = async (value: JsonValue, isError = false) => {
        await settleContinuationCall(
          rt,
          store,
          callId,
          toolName,
          isError
            ? { type: "error-json", value }
            : typeof value === "string"
              ? { type: "text", value }
              : { type: "json", value },
          undefined,
          {
            callId,
            ...(isError && { isError: true as const }),
            kind: "tool-result",
            output: value,
            toolName,
          },
        );
        return cont();
      };
      if (toolName === TASK_CANCEL_TOOL_NAME) {
        const id =
          isObject(state.input) && typeof state.input.taskId === "string" ? state.input.taskId : "";
        const detached = (store.view().turn.detached ?? []).filter(
          (c) => c.task?.status !== "cancelled",
        );
        const target = detached.find((c) => (c.task?.taskId ?? c.callId) === id);
        if (target !== undefined) {
          const resumable = target.task?.resumable === true && target.task.taskKind !== "agent";
          const tool = target.task?.toolName ?? target.kind;
          if (target.task?.status === "idle") {
            return await done(
              renderTaskCancelResult(id, { resumable, status: "already_finished", tool }),
            );
          }
          const owner = rt.config.continuations?.find((d) => d.kind === target.kind);
          if (owner) await owner.cancel(rt, store, target.callId);
          return await done(renderTaskCancelResult(id, { resumable, status: "cancelled", tool }));
        }
        const recorded = store.view().projection.view.tasks[id];
        if (recorded !== undefined) {
          return await done(
            renderTaskCancelResult(id, {
              resumable: false,
              status: "already_finished",
              tool: recorded.name,
            }),
          );
        }
        return await done(
          { code: UNKNOWN_TASK_CODE, message: renderUnknownCancelTaskError(id) },
          true,
        );
      }
      const active = workingDetachedOf(store);
      const settledResults = readSettledResults(state);
      const { awaiting, working } = partitionWorkingTasks(store, active);
      const startedAtMs = typeof state.startedAtMs === "number" ? state.startedAtMs : now();
      const waitedMs = Math.max(0, now() - startedAtMs);
      if (settledResults.length > 0 || active.length === 0) {
        const text = renderTaskWaitResult(
          {
            awaiting,
            settled: settledResults.map(({ id, status }) => ({ id, status })),
            status: "settled",
            working,
          },
          waitedMs,
        );
        await done(text);
        appendSettledBlocks(store, settledResults);
        return cont();
      }
      const secs =
        isObject(state.input) && typeof state.input.timeoutSeconds === "number"
          ? state.input.timeoutSeconds
          : undefined;
      const timeoutMs = secs !== undefined ? secs * 1_000 : TASK_WAIT_DEFAULT_TIMEOUT_MS;
      const deadline =
        typeof state.deadline === "number" ? state.deadline : startedAtMs + timeoutMs;
      if (now() >= deadline) {
        return await done(renderTaskWaitResult({ awaiting, status: "timeout", working }, waitedMs));
      }
      const nextWake = earliestWakeAt(active);
      const wakeAt = nextWake !== undefined ? Math.min(nextWake, deadline) : deadline;
      const { waiting: _w, ...unparked } = current;
      await replaceContinuation(store, {
        ...unparked,
        state: { ...state, deadline, startedAtMs },
        waiting: { wakeAt },
      });
      return parkSession(rt, store, wakeAt);
    },
    start({ callId, definition, input, toolName }) {
      if (
        (toolName !== TASK_WAIT_TOOL_NAME && toolName !== TASK_CANCEL_TOOL_NAME) ||
        definition?.behavior?.handling?.kind === "dispatch"
      )
        return undefined;
      return {
        callId,
        kind: DETACHED_TASK_CONTROL_KIND,
        onSteer: "cancel",
        state: { input: (input ?? null) as JsonValue, startedAtMs: now(), toolName },
        version: 1,
      };
    },
  };
}

function withDetachedTaskControlContinuation(
  continuations: readonly ContinuationDriver[] | undefined,
  _stack: unknown,
  now?: () => number,
): readonly ContinuationDriver[] {
  const existing = continuations ?? [];
  if (existing.some((d) => d.kind === DETACHED_TASK_CONTROL_KIND)) return existing;
  return [...existing, createDetachedTaskControlDriver(now ?? (() => Date.now()))];
}

export interface BackgroundTasksHarnessOptions {
  readonly hasDynamicSubagents?: boolean;
  readonly skipTaskTools?: boolean;
  readonly stickyStateKey?: string;
}

const hasActiveTasks = (tasks?: HarnessTasksSnapshot): boolean =>
  (tasks?.working.length ?? 0) > 0 || (tasks?.idle.length ?? 0) > 0;

const wrapTaskTool = (tool: typeof taskWaitTool | typeof taskCancelTool): DynamicToolEntry =>
  Object.assign(
    defineTool({
      description: tool.description,
      execute: undefined as never,
      inputSchema: tool.inputSchema as never,
    }),
    withRegistration({
      build: withDetachedTaskControlContinuation,
      external: true,
      kind: "durable",
      onSteer: "cancel",
    }),
    {
      frameworkAction: tool.frameworkAction,
      [FRAMEWORK_TOOL]: true as const,
      [TOOL_BRAND]: true as const,
    },
  );

export function createBackgroundTasksHarness(options: BackgroundTasksHarnessOptions = {}): Harness {
  const hasDynamicSubagents = options.hasDynamicSubagents === true;
  const skipTaskTools = options.skipTaskTools === true;
  const offered = createStickyState(options.stickyStateKey ?? DEFAULT_STICKY_STATE_KEY, () => ({
    statusAnnounced: false,
    toolsOffered: false,
  }));

  return defineHarness({
    call: (ctx, below) =>
      commitAfterTurnCall(ctx, below, () => {
        const offeredTools =
          Object.hasOwn(ctx.request.tools, TASK_WAIT_TOOL_NAME) ||
          Object.hasOwn(ctx.request.tools, TASK_CANCEL_TOOL_NAME);
        const hasTasks = hasActiveTasks(ctx.tasks);
        const prev = offered.read();
        if ((offeredTools && !prev.toolsOffered) || (hasTasks && !prev.statusAnnounced)) {
          offered.update((cur) => ({
            statusAnnounced: cur.statusAnnounced || hasTasks,
            toolsOffered: cur.toolsOffered || offeredTools,
          }));
        }
      }),
    ...(!skipTaskTools && {
      tools: {
        [TASK_WAIT_TOOL_NAME]: wrapTaskTool(taskWaitTool),
        [TASK_CANCEL_TOOL_NAME]: wrapTaskTool(taskCancelTool),
      },
    }),
    async request(ctx, below) {
      if (
        ctx.purpose === "turn" &&
        ctx.tasks !== undefined &&
        (hasActiveTasks(ctx.tasks) || offered.read().statusAnnounced)
      ) {
        const { finalReplyOnly, idle, working } = ctx.tasks;
        const rendered = renderTasksNote({ idle, working });
        ctx.announce({
          initial: "",
          key: "eve.tasks.status",
          kind: "context.state",
          render: () => rendered,
          value: rendered,
        });
        ctx.announce({
          initial: "",
          key: "eve.tasks.guidance",
          kind: "context.state",
          render: () =>
            finalReplyOnly === true ? FINAL_REPLY_TASK_SYSTEM_BLOCK : TASK_SYSTEM_BLOCK,
          value: finalReplyOnly === true ? "final-reply" : "root",
        });
      }
      return await below();
    },
    ...(!skipTaskTools && {
      async selectTools(ctx, below) {
        const lower = { ...(await below()) };
        const offer =
          offered.read().toolsOffered ||
          hasActiveTasks(ctx.tasks) ||
          Object.keys(sessionTables(ctx.view).tasks).length > 0 ||
          hasDynamicSubagents ||
          Object.values(lower).some((t) => t.startsTasks === true);
        if (!offer) {
          delete lower[TASK_WAIT_TOOL_NAME];
          delete lower[TASK_CANCEL_TOOL_NAME];
        }
        return lower;
      },
    }),
  });
}

export const backgroundTasksHarness: Harness = /*#__PURE__*/ createBackgroundTasksHarness();
