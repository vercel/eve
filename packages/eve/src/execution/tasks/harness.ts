import { commitAfterTurnCall, createStickyState } from "#execution/catalog/sticky-state.js";
import { FRAMEWORK_TOOL } from "#execution/core/tool-registration.js";
import {
  FINAL_REPLY_TASK_SYSTEM_BLOCK,
  renderTasksNote,
  TASK_SYSTEM_BLOCK,
} from "#execution/tasks/render.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import {
  defineHarness,
  type Harness,
  type HarnessTasksSnapshot,
} from "#shared/harness-definition.js";
import { defineTool, type DynamicToolEntry } from "#tools/definition.js";
import { taskCancelTool } from "#tools/provided/task-cancel.js";
import { taskWaitTool } from "#tools/provided/task-wait.js";

const DEFAULT_STICKY_STATE_KEY = "eve/tasks-offered";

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
