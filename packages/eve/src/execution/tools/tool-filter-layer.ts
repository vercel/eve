import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";

export interface ToolFilterPolicy {
  readonly allowedTools?: readonly string[];
  readonly disallowedTools?: readonly string[];
}

export function toolFilterLayer(policy: ToolFilterPolicy = {}): HarnessLayer {
  const staticAllowed =
    policy.allowedTools === undefined ? undefined : new Set(policy.allowedTools);
  const staticDisallowed =
    policy.disallowedTools === undefined ? undefined : new Set(policy.disallowedTools);

  return {
    id: "eve.tool-filter",
    label: "agent tool filter",
    resolveTools: async (run, below) => {
      const lower = await below();
      const dynamicConfig = run.container.get(DynamicSubagentAgentConfigKey);
      const allowed =
        dynamicConfig?.tools !== undefined ? new Set(dynamicConfig.tools) : staticAllowed;
      const disallowed =
        dynamicConfig?.disallowedTools !== undefined
          ? new Set(dynamicConfig.disallowedTools)
          : staticDisallowed;

      if (allowed === undefined && disallowed === undefined) {
        return lower;
      }

      const entries = new Map(lower.entries);
      for (const name of entries.keys()) {
        if (allowed !== undefined && !allowed.has(name)) {
          entries.delete(name);
          continue;
        }
        if (disallowed !== undefined && disallowed.has(name)) {
          entries.delete(name);
        }
      }
      return { ...lower, entries };
    },
  };
}
