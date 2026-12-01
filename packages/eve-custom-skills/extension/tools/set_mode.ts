import { defineTool } from "eve/tools";
import { z } from "zod";

import type { SkillChange } from "../lib/lifecycle.ts";
import {
  idField,
  modeField,
  nameField,
  NEXT_TURN,
  requireSkillId,
  scopeField,
  skillChange,
  versionField,
} from "../lib/tool-support.ts";

const inputSchema = z.object({
  name: nameField,
  id: idField,
  version: versionField,
  mode: modeField,
  scope: scopeField,
});

const { approval, execute } = skillChange<z.infer<typeof inputSchema>, SkillChange, object>({
  failure: "Failed to change the application mode.",
  fallbackCard: ({ name, version, mode }) => `Set skill "${name}" version ${version} to ${mode}?`,
  async plan(input, { skills, scope }) {
    const name = skills.normalizeName(input.name);
    const planned = await skills.planSetMode(scope, name, input.version, input.mode);
    requireSkillId(name, planned.head.id, input.id);
    return planned;
  },
  format: ({ skill, previous }) => ({
    output: {
      name: skill.name,
      liveVersion: skill.version,
      applicationMode: skill.applicationMode,
      message: `"${skill.name}" version ${skill.version} is now ${skill.applicationMode}. ${NEXT_TURN}`,
    },
    ...(previous.applicationMode !== skill.applicationMode && {
      change: { kind: "mode" as const, skill, previous },
    }),
  }),
});

/** Changes how a custom skill's live version applies. */
export default defineTool({
  deferred: true,
  label: {
    start: ({ name, mode }) => `Setting ${name} to ${mode}`,
    complete: ({ name, mode }) => `Set ${name} to ${mode}`,
  },
  description:
    "Change how the live version of a custom skill applies. Pass the exact live version. In a shared scope the change may need approval; the approval card is the only confirmation.",
  inputSchema,
  approval,
  execute,
});
