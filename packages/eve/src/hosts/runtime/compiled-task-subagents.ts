import { CORE_TASK_CANCEL_TOOL_NAME, CORE_TASK_WAIT_TOOL_NAME } from "#embed/bare-core-agent.js";
import { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";
import type { CoreSubagentDefinition } from "#embed/core-agent.js";
import type * as SP from "#execution/core/sessions-port.js";
import { renderTaskReceipt, renderTaskResults, TASK_RESULT_TAG } from "#execution/tasks/render.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import * as TT from "#protocol/task-tools.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

const compiledSubagentInputSchema = builtinJsonSchema(
  objectSchema(
    {
      message: { description: "Self-contained instructions for the agent.", type: "string" },
      prompt: { type: "string" },
      taskId: { type: "string" },
    } as never,
    [],
  ),
);

const compiledTaskWaitInputSchema = builtinJsonSchema(
  objectSchema(
    {
      timeoutSeconds: {
        description: TT.TASK_WAIT_TIMEOUT_DESCRIPTION,
        minimum: 1,
        type: "integer",
      },
    } as never,
    [],
  ),
);

const compiledTaskCancelInputSchema = builtinJsonSchema(
  objectSchema(
    {
      taskId: {
        description: TT.TASK_CANCEL_TASK_ID_DESCRIPTION,
        minLength: 1,
        type: "string",
      },
    } as never,
    ["taskId"],
  ),
);

export function createSelfAgentResumableTool(input: {
  readonly deferred?: boolean;
  readonly description: string;
  readonly name: string;
  readonly resolveTarget: () => CoreSubagentDefinition;
}) {
  return defineResumableTool<
    { readonly message?: string; readonly prompt?: string; readonly taskId?: string },
    { readonly name: string }
  >({
    ...(input.deferred === true && { visibility: "deferred" as const }),
    description: input.description,
    inputSchema: compiledSubagentInputSchema,
    onCancel: async (state, ctx) => {
      await ctx.sessions?.cancel(state?.name ?? ctx.callId);
      return {
        isError: true,
        output: "The subagent call was cancelled before it finished.",
      };
    },
    onSteer: "cancel",
    resume: () => ({ done: "" }),
    start: async ({ message, prompt, taskId }, ctx) => {
      const text = message ?? prompt;
      if (typeof text !== "string" || text.length === 0) {
        throw new Error(`Subagent "${input.name}" requires a non-empty message.`);
      }
      const sessions = ctx.sessions;
      if (!sessions) throw new Error(`Tool "${input.name}" requires ctx.sessions.`);
      const taskName = taskId ?? ctx.callId;
      await sessions.open(taskName, {
        agent: input.resolveTarget(),
        onSettle: "deliver",
        relayApprovals: "human",
      });
      await sessions.send(taskName, text);
      return { done: renderTaskReceipt({ id: taskName, resumable: true, tool: input.name }) };
    },
  });
}

export function compiledSubagentTaskToolsHarness(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
): Harness {
  const entries = Object.entries(subagents);
  const delegation = { targets: subagents };
  const tools = Object.fromEntries(
    entries.map(([target, spec]) => [
      target,
      defineResumableTool<
        { readonly message?: string; readonly prompt?: string; readonly taskId?: string },
        { readonly name: string }
      >({
        ...(spec.deferred === true && { visibility: "deferred" as const }),
        delegation,
        description: spec.description || `Delegate a task to the "${target}" subagent.`,
        inputSchema: compiledSubagentInputSchema,
        onCancel: async (state, ctx) => {
          await ctx.sessions?.cancel(state?.name ?? ctx.callId);
          return {
            isError: true,
            output: "The subagent call was cancelled before it finished.",
          };
        },
        onSteer: "cancel",
        resume: () => ({ done: "" }),
        start: async ({ message, prompt, taskId }, ctx) => {
          const text = message ?? prompt;
          if (typeof text !== "string" || text.length === 0) {
            throw new Error(`Subagent "${target}" requires a non-empty message.`);
          }
          const sessions = ctx.sessions;
          if (!sessions) throw new Error(`Tool "${target}" requires ctx.sessions.`);
          const name = taskId ?? ctx.callId;
          await sessions.open(name, {
            agent: target,
            onSettle: "deliver",
            relayApprovals: "human",
          });
          await sessions.send(name, text);
          return { done: renderTaskReceipt({ id: name, resumable: true, tool: target }) };
        },
      }),
    ]),
  );

  const taskResultFromEvent = (ev: SP.ChildSessionEvent) => ({
    body:
      ev.kind === "settled"
        ? typeof ev.output === "string"
          ? ev.output
          : ev.output !== undefined
            ? JSON.stringify(ev.output)
            : ""
        : (ev.error ?? "Subagent failed."),
    status: (ev.kind === "settled" ? "completed" : "failed") as "completed" | "failed",
    taskId: ev.name,
    tool: ev.target,
  });

  return defineHarness({
    async request(_ctx, below) {
      const req = await below();
      const nextMessages: (typeof req.messages)[number][] = [];
      let changed = false;
      for (const msg of req.messages) {
        if (msg.role === "tool" && Array.isArray(msg.content)) {
          const xmlParts: string[] = [];
          const nextContent = msg.content.map((part) => {
            if (part.type !== "tool-result" || part.toolName !== CORE_TASK_WAIT_TOOL_NAME) {
              return part;
            }
            const value = typeof part.output === "string" ? part.output : undefined;
            if (value === undefined || !value.startsWith(`${TASK_RESULT_TAG} `)) return part;
            xmlParts.push(value);
            changed = true;
            return {
              ...part,
              output: "Background task settled.",
              outputKind: "text" as const,
            };
          });
          if (xmlParts.length > 0) {
            nextMessages.push({ ...msg, content: nextContent });
            nextMessages.push({ content: xmlParts.join("\n"), role: "user" });
            continue;
          }
        }
        nextMessages.push(msg);
      }
      return changed ? { ...req, messages: nextMessages } : req;
    },
    tools: {
      ...tools,
      [CORE_TASK_WAIT_TOOL_NAME]: defineResumableTool<
        { readonly timeoutSeconds?: number },
        { readonly names: readonly string[]; readonly waitSeconds: number }
      >({
        delegation,
        description: TT.TASK_WAIT_DESCRIPTION,
        inputSchema: compiledTaskWaitInputSchema,
        onSteer: "cancel",
        resume: ({ names, waitSeconds }, ev) => {
          if (ev.kind === "child" && ev.timedOut) {
            return { done: `Still running after ${waitSeconds}s: ${names.join(", ")}.` };
          }
          if (ev.kind === "child" && ev.childEvents.length > 0) {
            const first = ev.childEvents[0]!;
            return {
              done: renderTaskResults(ev.childEvents.map(taskResultFromEvent)),
              ...(first.usage && { usage: first.usage }),
            };
          }
          return { done: "No background tasks are running." };
        },
        start: async ({ timeoutSeconds }, ctx) => {
          const waitSeconds = timeoutSeconds ?? 1_800;
          const sessions = ctx.sessions;
          if (!sessions)
            throw new Error(`Tool "${CORE_TASK_WAIT_TOOL_NAME}" requires ctx.sessions.`);
          const names = (await sessions.status())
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
      [CORE_TASK_CANCEL_TOOL_NAME]: defineResumableTool<{ readonly taskId: string }, null>({
        delegation,
        description: TT.TASK_CANCEL_DESCRIPTION,
        inputSchema: compiledTaskCancelInputSchema,
        onSteer: "cancel",
        resume: () => ({ done: "" }),
        start: async ({ taskId }, ctx) => {
          const sessions = ctx.sessions;
          if (!sessions) {
            throw new Error(`Tool "${CORE_TASK_CANCEL_TOOL_NAME}" requires ctx.sessions.`);
          }
          if (!(await sessions.status(taskId)).length) {
            return { done: `Unknown task "${taskId}".`, isError: true };
          }
          await sessions.cancel(taskId);
          return { done: `Cancelled task ${taskId}.` };
        },
      }),
    },
  });
}
