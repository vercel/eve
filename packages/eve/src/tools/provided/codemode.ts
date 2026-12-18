import { workflow, type WorkflowExecuteTool, type WorkflowToolInput } from "./workflow.js";

/** Options for {@link codemode}, such as the maximum number of child-agent calls per program. */
export interface CodemodeToolOptions {
  /** Maximum child-agent calls per program, from 1 to 128. Defaults to 100. */
  readonly maxSubagents?: number;
}

/**
 * Input to the `codemode` tool: the body of an async JavaScript function that composes tools,
 * connections, and agents and returns one JSON-serializable value.
 */
export type CodemodeToolInput = WorkflowToolInput;

/** The foreground code-mode tool {@link codemode} returns. */
export type CodemodeTool = WorkflowExecuteTool;

/**
 * Defines a model-facing code-mode tool backed by isolated runtime JavaScript.
 *
 * Preset for `workflow({ mode: "execute", tools: true })` from `eve/tools/workflow`.
 * Re-export the default for standard limits, or call `codemode({ maxSubagents })` to customize
 * the child-agent budget:
 *
 * ```ts
 * // agent/tools/codemode.ts
 * export { default } from "eve/tools/codemode";
 * ```
 */
export function codemode(options: CodemodeToolOptions = {}): CodemodeTool {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("codemode options must be an object.");
  }
  const unknownKeys = Object.keys(options).filter((key) => key !== "maxSubagents");
  if (unknownKeys.length > 0) {
    throw new TypeError(`codemode options do not support ${unknownKeys.join(", ")}.`);
  }
  return workflow({
    ...(options.maxSubagents !== undefined && { maxSubagents: options.maxSubagents }),
    mode: "execute",
    tools: true,
  });
}

/** Default `codemode` tool definition configured with standard limits (up to 100 child-agent calls per program). */
const defaultCodemodeTool: CodemodeTool = codemode();

export default defaultCodemodeTool;
