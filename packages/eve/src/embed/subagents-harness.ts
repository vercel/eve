import type { ApprovalPolicy } from "#approval/definition.js";
import {
  CORE_SUBAGENT_TOOL_NAME,
  CORE_TASK_CANCEL_TOOL_NAME,
  CORE_TASK_WAIT_TOOL_NAME,
  type CoreSubagentDefinition,
} from "#embed/bare-core-agent.js";
import { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";
import type { StackContinuationBuilder } from "#execution/core/continuation-driver.js";
import { withRegistration } from "#execution/core/tool-registration.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { defineHarness, type Harness, type HarnessDefinition } from "#shared/harness-definition.js";
import type { ToolDefinition } from "#tools/definition.js";

export function assertNoSubagentToolCollision(
  id: string,
  subagents: Readonly<Record<string, CoreSubagentDefinition>> | undefined,
  existingTools: ReadonlySet<string>,
): void {
  if (subagents === undefined || Object.keys(subagents).length === 0) return;
  for (const name of [
    CORE_SUBAGENT_TOOL_NAME,
    CORE_TASK_WAIT_TOOL_NAME,
    CORE_TASK_CANCEL_TOOL_NAME,
  ]) {
    if (existingTools.has(name)) {
      throw new Error(`Core agent "${id}" cannot define both tool "${name}" and subagents.`);
    }
  }
}

export function subagentToolsHarness(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  builder?: StackContinuationBuilder,
  parentApproval?: ApprovalPolicy,
): Harness {
  const targets = Object.keys(subagents);
  if (targets.length === 0) return defineHarness({});
  const taskInput = builtinJsonSchema(objectSchema({ taskId: { type: "string" } }, ["taskId"]));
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
    provideTools: {
      [CORE_SUBAGENT_TOOL_NAME]: mark(
        {
          description: `Delegate to a subagent. Set background to start it as a task and keep working.\n${targets.map((n) => `- ${n}: ${subagents[n]!.description}`).join("\n")}`,
          inputSchema: builtinJsonSchema(
            objectSchema(
              {
                background: { type: "boolean" },
                prompt: { type: "string" },
                target: { enum: [...targets], type: "string" },
              },
              ["prompt", "target"],
            ),
          ),
        },
        true,
      ),
      [CORE_TASK_WAIT_TOOL_NAME]: mark({
        description: "Wait for a background task and return its result.",
        inputSchema: taskInput,
      }),
      [CORE_TASK_CANCEL_TOOL_NAME]: mark({
        description: "Cancel a background task.",
        inputSchema: taskInput,
      }),
    },
  };
  return defineHarness(definition);
}
