import { withStackCodeModeContinuation } from "#execution/code-mode/continuation-driver.js";
import { PROGRAM_MAX_CALLS } from "#execution/code-mode/limits.js";
import { truncateProgramModelOutput } from "#execution/code-mode/result.js";
import { STACK_CONTINUATION_BUILDER } from "#execution/core/continuation-driver.js";
import {
  DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS,
  parseWorkflowProgramOptions,
} from "#execution/dynamic-workflow/schema.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";
import type { ToolDefinition } from "#tools/definition.js";
import { frameworkTool } from "#tools/provided/framework-tool.js";
import { defineJsonSchema } from "#tools/schema.js";
import { attachWorkflowProgramOptions } from "#tools/workflow-program-input.js";

export interface CodeModeHarnessOptions {
  readonly maxSubagents?: number;
  readonly name?: string;
}

interface CodeModeToolInput {
  readonly js: string;
}

const codeModeInputSchema = defineJsonSchema<CodeModeToolInput>({
  additionalProperties: false,
  properties: {
    js: {
      description:
        'JavaScript statements executed inside an async function. Supply only the body, without a surrounding function declaration or arrow function. Call tools, connections, and agents as `await tools.<name>(input)` (`tools["name"](input)` when the name is not an identifier), find unlisted tools with `await search({ query })`, or use `await ctx.agent(name, { message, outputSchema? })` as an alias for agent calls (also accepts `model` and `reasoning` when the target tool declares them, such as `agent({ models })`). Return one JSON-serializable value.',
      type: "string",
    },
  },
  required: ["js"],
  type: "object",
});

export function codeModeTool(
  options?: Pick<CodeModeHarnessOptions, "maxSubagents"> & {
    readonly exclude?: readonly string[];
  },
): ToolDefinition<CodeModeToolInput, JsonValue> {
  const parsed = parseWorkflowProgramOptions({
    ...(options?.exclude !== undefined && { exclude: options.exclude }),
    maxSubagents: options?.maxSubagents ?? DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS,
    tools: true,
  });
  const description = [
    "Run an async JavaScript function body in the foreground that calls your tools, connections, and agents, and returns one JSON-serializable value.",
    "Runs in the foreground: the current turn waits until the program finishes and receives its result directly.",
    'Call any callable tool, connection tool, or agent by its flat catalog name as `await tools.<name>(input)` (use `tools["name"](input)` when the name is not an identifier).',
    ...(parsed.exclude === undefined
      ? []
      : ["Some tools and agents are unavailable in this program. Call those directly instead."]),
    "Call `await search({ query })` to find tools that are not in your tool list.",
    "`await ctx.agent(name, { message, outputSchema? })` is available as an alias for `await tools[name](...)` (also accepts `model` and `reasoning` when the target tool declares them, such as `agent({ models })`).",
    "Each call resolves to the tool's output (or an agent's reply, or a value matching `outputSchema` when provided); a failed or rejected call throws.",
    "Start independent calls together with `Promise.all` so concurrent work runs together and approvals are requested at once, and await every call before returning.",
    "There is no fetch, file system, timers, or imports. `console.log` output is captured and returned with the result.",
    `The program may make at most ${String(PROGRAM_MAX_CALLS)} total calls and invoke at most ${String(parsed.maxSubagents)} agents.`,
  ].join(" ");
  const tool: Record<symbol, unknown> & ToolDefinition<CodeModeToolInput, JsonValue> = {
    description,
    execute: undefined as never,
    inputSchema: codeModeInputSchema,
    toModelOutput: truncateProgramModelOutput,
  };
  tool[TOOL_BRAND] = true;
  tool[STACK_CONTINUATION_BUILDER] = withStackCodeModeContinuation;
  return attachWorkflowProgramOptions(frameworkTool(tool), {
    ...(parsed.exclude !== undefined && { exclude: parsed.exclude }),
    maxSubagents: parsed.maxSubagents,
    tools: true,
  });
}

export function codeModeHarness(options?: CodeModeHarnessOptions): Harness {
  const name = options?.name ?? "workflow";
  return defineHarness({
    provideTools: {
      [name]: codeModeTool(
        options?.maxSubagents === undefined ? undefined : { maxSubagents: options.maxSubagents },
      ),
    },
  });
}
