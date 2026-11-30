import {
  DEFAULT_TOOL_MODULES,
  DEFAULT_TOOLS,
  type DefaultToolName,
} from "#framework/sources/default-tools.js";
import { codeSandbox, type CodeSandbox } from "#runtime/sandbox/code-sandbox.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";

const SANDBOX_TOOLS: ReadonlySet<DefaultToolName> = new Set([
  "bash",
  "read_file",
  "write_file",
  "edit_file",
]);
import {
  defaultWebSearch,
  resolveWebSearchActivityLabel,
  WEB_SEARCH_TOOL_DESCRIPTION,
} from "#tools/provided/web-search.js";
import { UNSPECIFIED_INPUT_SCHEMA } from "#tools/schema.js";
import type { Definition } from "./definition.js";
import { selfAgentToolDefinition } from "./delegation.js";
import { toolEntries, toolsDefinition } from "./tools.js";

export type CodeDefaultToolName = DefaultToolName | "agent";

export type ApprovableDefaultToolName = Exclude<DefaultToolName, "web_search">;

type DefaultTool<Name extends ApprovableDefaultToolName> = Awaited<
  ReturnType<(typeof DEFAULT_TOOL_MODULES)[Name]["loadNamespace"]>
>["default"];

export type DefaultToolApprovals = {
  readonly [Name in ApprovableDefaultToolName]?: DefaultTool<Name>["approval"];
};

export interface EveDefaultsOptions {
  readonly without?: readonly CodeDefaultToolName[];
  readonly sandbox?: CodeSandbox;
  readonly approval?: DefaultToolApprovals;
}

export function sandboxDefinition(sandbox: CodeSandbox): Definition {
  return {
    contribute: () => ({}),
    id: "sandbox",
    label: "sandbox.ts",
    resources: { sandbox },
  };
}

export const eve = {
  defaults(options: EveDefaultsOptions = {}): Definition[] {
    const without = new Set<CodeDefaultToolName>(options.without ?? []);
    const names = DEFAULT_TOOLS.filter((name) => !without.has(name));
    const definitions = names.map((name) => DEFAULT_TOOL_DEFINITIONS[name](options));
    if (!without.has("agent")) definitions.push(selfAgentToolDefinition);
    if (!names.some((name) => SANDBOX_TOOLS.has(name))) return definitions;
    const sandbox = options.sandbox ?? codeSandbox(JustBashSandbox.environment({}));
    return [sandboxDefinition(sandbox), ...definitions];
  },
} as const;

const DEFAULT_TOOL_DEFINITIONS: {
  readonly [Name in DefaultToolName]: (options: EveDefaultsOptions) => Definition;
} = {
  bash: (options) => codedTool("bash", options.approval?.bash),
  edit_file: (options) => codedTool("edit_file", options.approval?.edit_file),
  read_file: (options) => codedTool("read_file", options.approval?.read_file),
  web_fetch: (options) => codedTool("web_fetch", options.approval?.web_fetch),
  web_search: () => webSearchDefinition,
  write_file: (options) => codedTool("write_file", options.approval?.write_file),
};

function codedTool<Name extends ApprovableDefaultToolName>(
  name: Name,
  approval: DefaultTool<Name>["approval"],
): Definition {
  const module = DEFAULT_TOOL_MODULES[name];
  return toolsDefinition({ logicalPath: module.logicalPath, slug: name }, async () => {
    const tool = (await module.loadNamespace()).default;
    // oxlint-disable-next-line typescript/no-explicit-any -- preserves the tool's own input/output types.
    return approval === undefined ? tool : defineTool({ ...(tool as any), approval });
  });
}

const webSearchDefinition: Definition = {
  contribute: () => ({
    tools: () => ({
      entries: toolEntries(
        [
          {
            behavior: {
              availability: [],
              handling: { kind: "provider-tool", provider: defaultWebSearch.provider },
            },
            description: WEB_SEARCH_TOOL_DESCRIPTION,
            frameworkTool: true,
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
            label: { start: resolveWebSearchActivityLabel },
            name: "web_search",
          },
        ],
        "tool::web_search",
      ),
    }),
  }),
  id: "tool::web_search",
  label: "tools/web_search.ts",
};
