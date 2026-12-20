import { activeTurnIdOf } from "#protocol/session-projection.js";
import { anchorToTurn, createFrameworkUserMessage } from "#harness/messages.js";
import { endRunningTask } from "#harness/session-machine/transitions.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { commitAfterTurnCall, createStickyState } from "#execution/catalog/sticky-state.js";
import {
  continuationsOfKind,
  findContinuation,
  replaceContinuation,
  settleContinuationCall,
  type ContinuationDriver,
} from "#execution/core/continuation-driver.js";
import { parkSession } from "#execution/core/step-session.js";
import { FRAMEWORK_TOOL, withRegistration } from "#execution/core/tool-registration.js";
import {
  FINAL_REPLY_TASK_SYSTEM_BLOCK,
  renderTasksNote,
  TASK_SYSTEM_BLOCK,
} from "#execution/tasks/render.js";
import { earliestWakeAt } from "#kernel/continuation.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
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

function createDetachedTaskControlDriver(now: () => number): ContinuationDriver {
  return {
    async cancel(rt, store, callId) {
      const current = findContinuation(store, callId, DETACHED_TASK_CONTROL_KIND);
      const toolName =
        current && isObject(current.state) && typeof current.state.toolName === "string"
          ? current.state.toolName
          : TASK_WAIT_TOOL_NAME;
      await settleContinuationCall(rt, store, callId, toolName, {
        type: "json",
        value: { interrupted: true },
      });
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
      const active = store.view().turn.detached ?? [];
      if (toolName === TASK_CANCEL_TOOL_NAME) {
        const id =
          isObject(state.input) && typeof state.input.taskId === "string" ? state.input.taskId : "";
        const target = active.find((c) => {
          if (c.callId === id) return true;
          const st = isObject(c.state) && isObject(c.state.state) ? c.state.state : undefined;
          return typeof st?.taskId === "string" && st.taskId === id;
        });
        if (!target) {
          const view = store.view();
          const runningTask = view.projection.view.tasks[id];
          if (runningTask?.status === "running") {
            const sessions = rt.hostPorts?.host?.sessions;
            if (sessions) {
              const port = sessions.createPort({ callId, ctx: rt.ctx, runtime: rt, store });
              await port.cancel(id).catch(() => undefined);
              await port.close(id).catch(() => undefined);
            }
            if (store.view().projection.view.tasks[id]?.status === "running") {
              await store.apply(endRunningTask(store.view(), id, "cancelled"));
            }
            return await done(`Cancelled background task "${id}".`);
          }
          return await done({ code: UNKNOWN_TASK_CODE, message: `No active task "${id}".` }, true);
        }
        const owner = rt.config.continuations?.find((d) => d.kind === target.kind);
        if (owner) await owner.cancel(rt, store, target.callId);
        return await done(`Cancelled background task "${id}".`);
      }
      if (typeof state.completed === "string") {
        await done(state.completed);
        const turnId = activeTurnIdOf(store.view().projection);
        const msg = createFrameworkUserMessage("task.result", state.completed);
        store.setSession(
          changeHistory(store.session(), {
            append: [turnId === undefined ? msg : anchorToTurn(msg, turnId)],
          }),
        );
        return cont();
      }
      if (!active.length) return await done("No background tasks running.");
      const secs =
        isObject(state.input) && typeof state.input.timeoutSeconds === "number"
          ? state.input.timeoutSeconds
          : undefined;
      const deadline =
        typeof state.deadline === "number"
          ? state.deadline
          : secs !== undefined
            ? now() + secs * 1_000
            : undefined;
      if (deadline !== undefined && now() >= deadline)
        return await done("Timed out waiting for background tasks.");
      const nextWake = earliestWakeAt(active);
      const wakeAt =
        nextWake !== undefined && deadline !== undefined
          ? Math.min(nextWake, deadline)
          : (nextWake ?? deadline);
      let unparkedChild = false;
      for (const entry of active) {
        if (entry.waiting?.hookTokens?.includes("detached-child-wait")) {
          const { waiting: _ew, ...ready } = entry;
          await replaceContinuation(store, ready);
          unparkedChild = true;
        }
      }
      const { waiting: _w, ...unparked } = current;
      await replaceContinuation(store, {
        ...unparked,
        state: { ...state, ...(deadline !== undefined && { deadline }) },
        waiting: wakeAt !== undefined ? { wakeAt } : { hookTokens: ["detached-task-done"] },
      });
      return unparkedChild ? cont() : parkSession(rt, store, wakeAt);
    },
    start({
      callId,
      definition,
      detached,
      hasHostBackgroundTasks,
      input,
      runningTaskIds,
      toolName,
    }) {
      if (
        (toolName !== TASK_WAIT_TOOL_NAME && toolName !== TASK_CANCEL_TOOL_NAME) ||
        definition?.behavior?.handling?.kind === "dispatch"
      )
        return undefined;
      const active = detached ?? [];
      if (hasHostBackgroundTasks) {
        if (toolName === TASK_CANCEL_TOOL_NAME) {
          const id = isObject(input) && typeof input.taskId === "string" ? input.taskId : "";
          const matchesDetached = active.some((c) => {
            if (c.callId === id) return true;
            const st = isObject(c.state) && isObject(c.state.state) ? c.state.state : undefined;
            return typeof st?.taskId === "string" && st.taskId === id;
          });
          if (!matchesDetached && !runningTaskIds?.has(id)) return undefined;
        } else if (active.length === 0) {
          return undefined;
        }
      }
      return {
        callId,
        kind: DETACHED_TASK_CONTROL_KIND,
        onSteer: "cancel",
        state: { input: (input ?? null) as JsonValue, toolName },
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
