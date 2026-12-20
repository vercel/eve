import { readActiveContextKey, updateActiveVirtualContext } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { defineState, type StateHandle } from "#definitions/authoring/state.js";
import type { ToolTable } from "#definitions/harness/stack.js";
import { sessionOffersTasks } from "#execution/catalog/step-catalog.js";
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
import { TOOL_WHEN } from "#shared/step-catalog.js";
import { defineTool, type DynamicToolEntry } from "#tools/definition.js";
import { taskCancelTool } from "#tools/provided/task-cancel.js";
import { taskWaitTool } from "#tools/provided/task-wait.js";

const FRAMEWORK_TOOL = /*#__PURE__*/ Symbol.for("eve.framework-tool");
const DEFAULT_STICKY_STATE_KEY = "eve/tasks-offered";
const StepHasActiveTasksKey = /*#__PURE__*/ new ContextKey<boolean>(
  "eve.internal.stepHasActiveTasks",
);
const StepHasSessionTasksKey = /*#__PURE__*/ new ContextKey<boolean>(
  "eve.internal.stepHasSessionTasks",
);

export interface BackgroundTasksHarnessOptions {
  readonly hasDynamicSubagents?: boolean;
  readonly stickyStateKey?: string;
}

interface BackgroundTasksOfferedState {
  readonly statusAnnounced: boolean;
  readonly toolsOffered: boolean;
}

const EMPTY_STATE: BackgroundTasksOfferedState = {
  statusAnnounced: false,
  toolsOffered: false,
};

const offeredStates = new Map<string, StateHandle<BackgroundTasksOfferedState>>();

function offeredStateFor(key: string): StateHandle<BackgroundTasksOfferedState> {
  let handle = offeredStates.get(key);
  if (handle === undefined) {
    handle = defineState<BackgroundTasksOfferedState>(key, () => ({ ...EMPTY_STATE }));
    offeredStates.set(key, handle);
  }
  return handle;
}

function readOfferedState(
  handle: StateHandle<BackgroundTasksOfferedState>,
): BackgroundTasksOfferedState {
  try {
    return handle.get();
  } catch {
    return EMPTY_STATE;
  }
}

function wrapTaskTool(
  tool: typeof taskWaitTool | typeof taskCancelTool,
  when: (table: ToolTable, subagent: boolean, tasks?: HarnessTasksSnapshot) => boolean,
): DynamicToolEntry {
  const entry = defineTool({
    description: tool.description,
    execute: undefined as never,
    inputSchema: tool.inputSchema as never,
  });
  return Object.assign(entry, {
    frameworkAction: tool.frameworkAction,
    [FRAMEWORK_TOOL]: true as const,
    [TOOL_BRAND]: true as const,
    [TOOL_WHEN]: when,
  });
}

export function createBackgroundTasksHarness(options: BackgroundTasksHarnessOptions = {}): Harness {
  const hasDynamicSubagents = options.hasDynamicSubagents === true;
  const offeredState = offeredStateFor(options.stickyStateKey ?? DEFAULT_STICKY_STATE_KEY);

  const offerTaskTools = (
    table: ToolTable,
    subagent: boolean,
    tasks?: HarnessTasksSnapshot,
  ): boolean =>
    readOfferedState(offeredState).toolsOffered ||
    readActiveContextKey(StepHasSessionTasksKey) === true ||
    (tasks?.working.length ?? 0) > 0 ||
    (tasks?.idle.length ?? 0) > 0 ||
    sessionOffersTasks({
      hasDynamicSubagents,
      session: { ...(subagent && { rootSessionId: "subagent" }) },
      tools: [...table.entries.values()].map(({ definition }) => definition),
    });

  return defineHarness({
    async call(ctx, below) {
      if (ctx.purpose !== "turn") return await below();
      let succeeded = false;
      try {
        const result = await below();
        succeeded = true;
        return result;
      } finally {
        if (succeeded || ctx.hasEmittedOutput) {
          const prev = readOfferedState(offeredState);
          const offeredTools =
            Object.hasOwn(ctx.request.tools, TASK_WAIT_TOOL_NAME) ||
            Object.hasOwn(ctx.request.tools, TASK_CANCEL_TOOL_NAME);
          const hasTasks = readActiveContextKey(StepHasActiveTasksKey) === true;
          if ((offeredTools && !prev.toolsOffered) || (hasTasks && !prev.statusAnnounced)) {
            try {
              offeredState.update((cur) => ({
                statusAnnounced: cur.statusAnnounced || hasTasks,
                toolsOffered: cur.toolsOffered || offeredTools,
              }));
            } catch {
              void 0;
            }
          }
        }
      }
    },
    provideTools: {
      [TASK_WAIT_TOOL_NAME]: wrapTaskTool(taskWaitTool, offerTaskTools),
      [TASK_CANCEL_TOOL_NAME]: wrapTaskTool(taskCancelTool, offerTaskTools),
    },
    async request(ctx, below) {
      if (ctx.purpose === "turn" && ctx.tasks !== undefined) {
        const { finalReplyOnly, idle, working } = ctx.tasks;
        const activeNow = working.length > 0 || idle.length > 0;
        updateActiveVirtualContext(StepHasActiveTasksKey, () => activeNow);
        const prev = readOfferedState(offeredState);
        if (activeNow || prev.statusAnnounced) {
          const rendered = renderTasksNote({ idle, working });
          ctx.announce({
            initial: "",
            key: "eve.tasks.status",
            kind: "context.state",
            render: () => rendered,
            value: rendered,
          });
          const variant = finalReplyOnly === true ? "final-reply" : "root";
          ctx.announce({
            initial: "",
            key: "eve.tasks.guidance",
            kind: "context.state",
            render: () =>
              finalReplyOnly === true ? FINAL_REPLY_TASK_SYSTEM_BLOCK : TASK_SYSTEM_BLOCK,
            value: variant,
          });
        }
      }
      return await below();
    },
    async tools(ctx, below) {
      updateActiveVirtualContext(
        StepHasSessionTasksKey,
        () => Object.keys(sessionTables(ctx.view).tasks).length > 0,
      );
      return await below();
    },
  });
}

export const backgroundTasksHarness: Harness = /*#__PURE__*/ createBackgroundTasksHarness();
