import type { Approval } from "#approval/definition.js";
import * as BA from "#embed/bare-core-agent.js";
import { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";
import type * as SP from "#execution/core/sessions-port.js";
import { renderTaskCancelResult } from "#execution/tasks/render.js";
import { defineResumableTool, type ToolTransition } from "#hosts/fenced/durable-tools.js";
import * as TT from "#protocol/task-tools.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";

type SubagentsMap = Readonly<Record<string, BA.CoreSubagentDefinition>>;
export interface SubagentsHarnessOptions extends Partial<SP.CoreSubagentDriverOptions> {
  readonly parentApproval?: Approval;
}

const harnessOptions = /*#__PURE__*/ new WeakMap<SubagentsMap, SubagentsHarnessOptions>();
export const getSubagentsHarnessOptions = (subagents: SubagentsMap) =>
  harnessOptions.get(subagents);

export function assertNoSubagentToolCollision(
  id: string,
  subagents: SubagentsMap | undefined,
  existingTools: ReadonlySet<string>,
): void {
  if (!subagents || !Object.keys(subagents).length) return;
  for (const name of [
    ...Object.keys(subagents),
    BA.CORE_TASK_WAIT_TOOL_NAME,
    BA.CORE_TASK_CANCEL_TOOL_NAME,
  ]) {
    if (existingTools.has(name)) {
      throw new Error(`Core agent "${id}" cannot define both tool "${name}" and subagents.`);
    }
  }
}

const schema = (props: Record<string, Record<string, unknown>>, req: readonly string[] = []) =>
  builtinJsonSchema(objectSchema(props as never, req));
const subagentInputSchema = /*#__PURE__*/ schema(
  {
    background: { type: "boolean" },
    outputSchema: { type: "object" },
    prompt: { type: "string" },
  },
  ["prompt"],
);
const taskWaitInputSchema = /*#__PURE__*/ schema({
  timeoutSeconds: { description: TT.TASK_WAIT_TIMEOUT_DESCRIPTION, minimum: 1, type: "integer" },
});
const taskCancelInputSchema = /*#__PURE__*/ schema(
  { taskId: { description: TT.TASK_CANCEL_TASK_ID_DESCRIPTION, minLength: 1, type: "string" } },
  ["taskId"],
);

const settleChild = (
  ev: SP.ChildSessionEvent | undefined,
  fallback = "Subagent failed.",
): ToolTransition<any, JsonValue> =>
  !ev
    ? { done: fallback, isError: fallback === "Subagent failed." }
    : ev.kind === "settled"
      ? { done: ev.output ?? "" }
      : {
          done: ev.error ?? "Subagent failed.",
          isError: true,
        };

const sessionsOf = (sessions: SP.ChildSessionsPort | undefined, tool: string) => {
  if (!sessions) throw new Error(`Tool "${tool}" requires ctx.sessions.`);
  return sessions;
};

export function subagentToolsHarness(
  subagents: SubagentsMap,
  parentApproval?: Approval,
  omitTools?: ReadonlySet<string>,
): Harness {
  const entries = Object.entries(subagents);
  if (!entries.length) return defineHarness({});
  const delegation = { ...(parentApproval && { parentApproval }), targets: subagents };
  const tools = Object.fromEntries(
    entries
      .filter(([target]) => !omitTools?.has(target))
      .map(([target, spec]) => [
        target,
        defineResumableTool<
          {
            readonly background?: boolean;
            readonly outputSchema?: unknown;
            readonly prompt: string;
          },
          { readonly name: string }
        >({
          ...(spec.deferred === true && { visibility: "deferred" as const }),
          delegation,
          description: spec.description || `Delegate a task to the "${target}" subagent.`,
          inputSchema: subagentInputSchema,
          onCancel: async (state, ctx) => {
            await ctx.sessions?.cancel(state?.name ?? ctx.callId);
            return {
              isError: true,
              output: "The subagent call was cancelled before it finished.",
            };
          },
          onSteer: "cancel",
          resume: (_state, ev) => settleChild(ev.kind === "child" ? ev.childEvents[0] : undefined),
          start: async ({ background, outputSchema, prompt }, ctx) => {
            if (outputSchema !== undefined) {
              throw new Error(
                `Subagent "${target}" does not support outputSchema on core-subagent continuations.`,
              );
            }
            const s = sessionsOf(ctx.sessions, target);
            const name = ctx.callId;
            await s.open(name, {
              agent: target,
              onSettle: background ? "deliver" : "manual",
              relayApprovals: "human",
            });
            await s.send(name, prompt);
            return background
              ? {
                  done: `Task ${name} started. Call ${BA.CORE_TASK_WAIT_TOOL_NAME} to wait for the next background task result.`,
                }
              : { state: { name }, wait: { child: [name] } };
          },
        }),
      ]),
  );

  if (Object.keys(tools).length === 0) return defineHarness({});

  return defineHarness({
    tools: {
      ...tools,
      ...(!omitTools?.has(BA.CORE_TASK_WAIT_TOOL_NAME) && {
        [BA.CORE_TASK_WAIT_TOOL_NAME]: defineResumableTool<
          { readonly timeoutSeconds?: number },
          { readonly names: readonly string[]; readonly waitSeconds: number }
        >({
          delegation,
          description: TT.TASK_WAIT_DESCRIPTION,
          inputSchema: taskWaitInputSchema,
          onSteer: "cancel",
          resume: ({ names, waitSeconds }, ev) =>
            ev.kind === "child" && ev.timedOut
              ? { done: `Still running after ${waitSeconds}s: ${names.join(", ")}.` }
              : settleChild(
                  ev.kind === "child" ? ev.childEvents[0] : undefined,
                  "No background tasks are running.",
                ),
          start: async ({ timeoutSeconds }, ctx) => {
            const waitSeconds = timeoutSeconds ?? 1_800;
            const names = (await sessionsOf(ctx.sessions, BA.CORE_TASK_WAIT_TOOL_NAME).status())
              .filter((s) => s.state !== "closed")
              .map((s) => s.name);
            return !names.length
              ? { done: "No background tasks are running." }
              : {
                  state: { names, waitSeconds },
                  wait: { child: names, wakeAt: ctx.now() + waitSeconds * 1_000 },
                };
          },
        }),
      }),
      ...(!omitTools?.has(BA.CORE_TASK_CANCEL_TOOL_NAME) && {
        [BA.CORE_TASK_CANCEL_TOOL_NAME]: defineResumableTool<{ readonly taskId: string }, null>(
          {
            delegation,
            description: TT.TASK_CANCEL_DESCRIPTION,
            inputSchema: taskCancelInputSchema,
            onSteer: "cancel",
            resume: () => ({ done: "" }),
            start: async ({ taskId }, ctx) => {
              const cancelledTask = await ctx.tasks?.cancel(taskId);
              if (cancelledTask?.status === "cancelled") {
                return { done: renderTaskCancelResult(taskId, cancelledTask) };
              }
              const s = sessionsOf(ctx.sessions, BA.CORE_TASK_CANCEL_TOOL_NAME);
              if ((await s.status(taskId)).length) {
                await s.cancel(taskId);
                return { done: `Cancelled task ${taskId}.` };
              }
              if (cancelledTask !== undefined) {
                return { done: renderTaskCancelResult(taskId, cancelledTask) };
              }
              return { done: `Unknown task "${taskId}".`, isError: true };
            },
          },
          { tasks: true },
        ),
      }),
    },
  });
}

export const subagentsHarness = (subagents: SubagentsMap, options?: SubagentsHarnessOptions) => (
  options && harnessOptions.set(subagents, options),
  subagentToolsHarness(subagents, options?.parentApproval)
);
