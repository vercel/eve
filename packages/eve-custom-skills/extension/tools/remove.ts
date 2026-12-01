import { defineTool } from "eve/tools";
import { z } from "zod";

import type { RemovedSkills } from "../lib/lifecycle.ts";
import { idField, nameField, scopeField, skillChange } from "../lib/tool-support.ts";

const inputSchema = z.object({
  skills: z
    .array(z.object({ name: nameField, id: idField }))
    .min(1)
    .max(25)
    .describe("Each skill to delete, by the name and id `list` returned."),
  scope: scopeField,
});

function subject(skills: readonly { readonly name: string }[]): string {
  return skills.length === 1 ? (skills[0]?.name ?? "1 skill") : `${skills.length} skills`;
}

const { approval, execute } = skillChange<z.infer<typeof inputSchema>, RemovedSkills, object>({
  failure: "Failed to delete the skills.",
  fallbackCard: ({ skills }) => `Delete ${subject(skills)} with every version?`,
  plan: (input, { skills, scope }) =>
    skills.planRemove(
      scope,
      input.skills.map(({ name, id }) => ({ name: skills.normalizeName(name), id })),
    ),
  format: ({ removed, notFound }) => ({
    output: {
      deleted: removed.map(({ name }) => name),
      notFound: notFound.map(({ name }) => name),
    },
    ...(removed.length > 0 && { change: { kind: "removed" as const, skills: removed } }),
  }),
});

/** Deletes custom skills with every version. */
export default defineTool({
  deferred: true,
  label: {
    start: ({ skills }) => `Deleting ${subject(skills)}`,
    complete: ({ skills }) => `Deleted ${subject(skills)}`,
  },
  description:
    "Permanently delete one or more custom skills in one scope with every version. Pass every skill, by the name and id `list` returned, in a single call rather than one call per skill. The approval card names them and is the only confirmation.",
  inputSchema,
  approval,
  execute,
});
