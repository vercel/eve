import type { Approval } from "#approval/definition.js";
import {
  CORE_TASK_CANCEL_TOOL_NAME,
  CORE_TASK_WAIT_TOOL_NAME,
  type CoreSubagentDefinition,
} from "#embed/bare-core-agent.js";
import { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";
import type { StackContinuationBuilder } from "#execution/core/continuation-driver.js";
import { withRegistration } from "#execution/core/tool-registration.js";
import {
  TASK_CANCEL_DESCRIPTION,
  TASK_CANCEL_TASK_ID_DESCRIPTION,
  TASK_WAIT_DESCRIPTION,
  TASK_WAIT_TIMEOUT_DESCRIPTION,
} from "#protocol/task-tools.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { defineHarness, type Harness, type HarnessDefinition } from "#shared/harness-definition.js";
import type { ToolDefinition } from "#tools/definition.js";

export function assertNoSubagentToolCollision(
  id: string,
  subagents: Readonly<Record<string, CoreSubagentDefinition>> | undefined,
  existingTools: ReadonlySet<string>,
): void {
  if (subagents === undefined) return;
  const targets = Object.keys(subagents);
  if (targets.length === 0) return;
  for (const name of [...targets, CORE_TASK_WAIT_TOOL_NAME, CORE_TASK_CANCEL_TOOL_NAME]) {
    if (existingTools.has(name)) {
      throw new Error(`Core agent "${id}" cannot define both tool "${name}" and subagents.`);
    }
  }
}

export function subagentToolsHarness(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  builder?: StackContinuationBuilder,
  parentApproval?: Approval,
): Harness {
  const entries = Object.entries(subagents);
  if (entries.length === 0) return defineHarness({});
  const subagentInput = builtinJsonSchema(
    objectSchema(
      {
        background: { type: "boolean" },
        prompt: { type: "string" },
      },
      ["prompt"],
    ),
  );
  const taskWaitInput = builtinJsonSchema({
    additionalProperties: false,
    properties: {
      timeoutSeconds: {
        description: TASK_WAIT_TIMEOUT_DESCRIPTION,
        minimum: 1,
        type: "integer",
      },
    },
    type: "object",
  });
  const taskCancelInput = builtinJsonSchema({
    additionalProperties: false,
    properties: {
      taskId: {
        description: TASK_CANCEL_TASK_ID_DESCRIPTION,
        minLength: 1,
        type: "string",
      },
    },
    required: ["taskId"],
    type: "object",
  });
  const mark = <T extends object>(tool: T, isAgent?: true) =>
    Object.assign(tool, {
      [TOOL_BRAND]: true,
      ...(isAgent === true &&
        withRegistration({
          ...(builder !== undefined && { build: builder }),
          delegation: {
            ...(parentApproval !== undefined && { parentApproval }),
            targets: subagents,
          },
          kind: "delegate",
        })),
    }) as T & ToolDefinition<any, any>;
  const definition: HarnessDefinition = {
    tools: {
      ...Object.fromEntries(
        entries.map(([name, spec]) => [
          name,
          mark(
            {
              ...(spec.deferred === true && { deferred: true }),
              description: spec.description || `Delegate a task to the "${name}" subagent.`,
              inputSchema: subagentInput,
            },
            true,
          ),
        ]),
      ),
      [CORE_TASK_WAIT_TOOL_NAME]: mark({
        description: TASK_WAIT_DESCRIPTION,
        inputSchema: taskWaitInput,
      }),
      [CORE_TASK_CANCEL_TOOL_NAME]: mark({
        description: TASK_CANCEL_DESCRIPTION,
        inputSchema: taskCancelInput,
      }),
    },
  };
  return defineHarness(definition);
}
