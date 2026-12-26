import { commitAfterTurnCall, createStickyState } from "#execution/catalog/sticky-state.js";
import { FRAMEWORK_TOOL } from "#execution/core/tool-registration.js";
import {
  FINAL_REPLY_TASK_SYSTEM_BLOCK,
  renderTaskCancelResult,
  renderTasksNote,
  renderTaskWaitResult,
  renderUnknownCancelTaskError,
  TASK_SYSTEM_BLOCK,
} from "#execution/tasks/render.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { TASK_WAIT_DEFAULT_TIMEOUT_MS } from "#protocol/task-calls.js";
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
import type { DynamicToolEntry } from "#tools/definition.js";
import { taskCancelTool } from "#tools/provided/task-cancel.js";
import { taskWaitTool } from "#tools/provided/task-wait.js";

const DEFAULT_STICKY_STATE_KEY = "eve/tasks-offered";

type TaskWaitState = {
  readonly deadline: number;
  readonly startedAtMs: number;
};

const resumableTaskWaitTool: DynamicToolEntry = Object.assign(
  defineResumableTool<unknown, TaskWaitState, string>(
    {
      description: taskWaitTool.description,
      inputSchema: taskWaitTool.inputSchema as never,
      onCancel(state, ctx) {
        const tasks = ctx.tasks!;
        const snap = tasks.snapshot();
        const settled = tasks.settled ?? [];
        const startedAtMs = state?.startedAtMs ?? ctx.now();
        const waitedMs = Math.max(0, ctx.now() - startedAtMs);
        if (settled.length > 0 || (snap.working.length === 0 && snap.awaiting.length === 0)) {
          tasks.deliverResultsAfterSettle(settled.map((entry) => entry.block));
          return renderTaskWaitResult(
            {
              awaiting: snap.awaiting,
              settled: settled.map(({ id, status }) => ({ id, status })),
              status: "settled",
              working: snap.working,
            },
            waitedMs,
          );
        }
        return renderTaskWaitResult(
          { awaiting: snap.awaiting, status: "interrupt", working: snap.working },
          waitedMs,
        );
      },
      onSteer: "cancel",
      resume(state, event, ctx) {
        const tasks = ctx.tasks!;
        const snap = tasks.snapshot();
        const now = ctx.now();
        const waitedMs = Math.max(0, now - state.startedAtMs);
        const settled = event.kind === "tasks" ? event.settled : [];
        if (settled.length > 0 || (snap.working.length === 0 && snap.awaiting.length === 0)) {
          tasks.deliverResultsAfterSettle(settled.map((entry) => entry.block));
          return {
            done: renderTaskWaitResult(
              {
                awaiting: snap.awaiting,
                settled: settled.map(({ id, status }) => ({ id, status })),
                status: "settled",
                working: snap.working,
              },
              waitedMs,
            ),
          };
        }
        if (now >= state.deadline) {
          return {
            done: renderTaskWaitResult(
              { awaiting: snap.awaiting, status: "timeout", working: snap.working },
              waitedMs,
            ),
          };
        }
        const wakeAt =
          snap.earliestWakeAt !== undefined
            ? Math.min(snap.earliestWakeAt, state.deadline)
            : state.deadline;
        return { state, wait: { tasks: true, wakeAt } };
      },
      start(input, ctx) {
        const tasks = ctx.tasks!;
        const snap = tasks.snapshot();
        const startedAtMs = ctx.now();
        if (snap.working.length === 0 && snap.awaiting.length === 0) {
          return {
            done: renderTaskWaitResult(
              { awaiting: snap.awaiting, settled: [], status: "settled", working: snap.working },
              0,
            ),
          };
        }
        const secs =
          isObject(input) && typeof input.timeoutSeconds === "number"
            ? input.timeoutSeconds
            : undefined;
        const timeoutMs = secs !== undefined ? secs * 1_000 : TASK_WAIT_DEFAULT_TIMEOUT_MS;
        const deadline = startedAtMs + timeoutMs;
        const wakeAt =
          snap.earliestWakeAt !== undefined ? Math.min(snap.earliestWakeAt, deadline) : deadline;
        return { state: { deadline, startedAtMs }, wait: { tasks: true, wakeAt } };
      },
    },
    { tasks: true },
  ),
  {
    frameworkAction: taskWaitTool.frameworkAction,
    [FRAMEWORK_TOOL]: true as const,
    [TOOL_BRAND]: true as const,
  },
);

const resumableTaskCancelTool: DynamicToolEntry = Object.assign(
  defineResumableTool<unknown, null, JsonValue>(
    {
      description: taskCancelTool.description,
      inputSchema: taskCancelTool.inputSchema as never,
      onCancel: () => "The task cancel call was interrupted.",
      onSteer: "cancel",
      resume: () => ({ done: "The task cancel call was interrupted." }),
      async start(input, ctx) {
        const id = isObject(input) && typeof input.taskId === "string" ? input.taskId : "";
        const outcome = await ctx.tasks!.cancel(id);
        if (outcome === undefined) {
          return {
            done: { code: UNKNOWN_TASK_CODE, message: renderUnknownCancelTaskError(id) },
            isError: true,
          };
        }
        return { done: renderTaskCancelResult(id, outcome) };
      },
    },
    { tasks: true },
  ),
  {
    frameworkAction: taskCancelTool.frameworkAction,
    [FRAMEWORK_TOOL]: true as const,
    [TOOL_BRAND]: true as const,
  },
);

export interface BackgroundTasksHarnessOptions {
  readonly hasDynamicSubagents?: boolean;
  readonly skipTaskTools?: boolean;
  readonly stickyStateKey?: string;
}

const hasActiveTasks = (tasks?: HarnessTasksSnapshot): boolean =>
  (tasks?.working.length ?? 0) > 0 || (tasks?.idle.length ?? 0) > 0;

export function createBackgroundTasksHarness(options: BackgroundTasksHarnessOptions = {}): Harness {
  const hasDynamicSubagents = options.hasDynamicSubagents === true;
  const skipTaskTools = options.skipTaskTools === true;
  const offered = createStickyState(options.stickyStateKey ?? DEFAULT_STICKY_STATE_KEY, () => ({
    statusAnnounced: false,
    toolsOffered: false,
  }));

  return defineHarness({
    call: (ctx, below) =>
      commitAfterTurnCall(ctx, below, async () => {
        const offeredTools =
          Object.hasOwn(ctx.request.tools, TASK_WAIT_TOOL_NAME) ||
          Object.hasOwn(ctx.request.tools, TASK_CANCEL_TOOL_NAME);
        const hasTasks = hasActiveTasks(await ctx.getTasks());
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
        [TASK_WAIT_TOOL_NAME]: resumableTaskWaitTool,
        [TASK_CANCEL_TOOL_NAME]: resumableTaskCancelTool,
      },
    }),
    async request(ctx, below) {
      if (ctx.purpose === "turn") {
        const tasks = await ctx.getTasks();
        if (tasks !== undefined && (hasActiveTasks(tasks) || offered.read().statusAnnounced)) {
          const { finalReplyOnly, idle, working } = tasks;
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
      }
      return await below();
    },
    ...(!skipTaskTools && {
      async selectTools(ctx, below) {
        const [base, tasks] = await Promise.all([below(), ctx.getTasks()]);
        const lower = { ...base };
        const offer =
          offered.read().toolsOffered ||
          hasActiveTasks(tasks) ||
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
