import { describe, expect, it } from "vitest";

import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import type {
  CatalogSkill,
  SkillLoadProvenance,
  SkillLoadResultPart,
} from "#execution/catalog/skills.js";
import {
  changedSkillAnnouncements,
  dynamicSkillAnnouncements,
  formatAvailableSkillsSection,
} from "#execution/skills/instructions.js";
import { announce } from "#definitions/messages.js";
import type { CallRecord } from "#definitions/harness/stack.js";
import type { HarnessModelMessage } from "#harness/messages.js";

function createTestSkill(
  overrides: Partial<NamedSkillDefinition & { readonly logicalPath?: string }> = {},
): NamedSkillDefinition {
  const name = overrides.name ?? "test-skill";

  return {
    description: "A test skill",
    logicalPath: `skills/${name}/SKILL.md`,
    content: "# Test\nDo the thing.",
    name,
    sourceId: "test-skill-source",
    sourceKind: "markdown",
    ...overrides,
  } as NamedSkillDefinition;
}

describe("formatAvailableSkillsSection", () => {
  it("returns null when there are no skills", () => {
    const result = formatAvailableSkillsSection([]);
    expect(result).toBeNull();
  });

  it("produces available skills menu listing all skills", () => {
    const skill = createTestSkill();
    const result = formatAvailableSkillsSection([skill]);

    expect(result).not.toBeNull();
    expect(result).toContain("Available skills");
    expect(result).toContain("Load the minimal matching skills with eve__skill({ name })");
    expect(result).toContain("`$HOME/.agents/skills/<skill>/`");
    expect(result).toContain("`skills/<skill>/` when `$HOME` is unavailable");
    expect(result).toContain("resolve sibling references relative to that `SKILL.md`");
    expect(result).toContain("omitted static skills stay available");
    expect(result).toContain(
      "- test-skill: A test skill (path: $HOME/.agents/skills/test-skill/SKILL.md)",
    );
  });

  it("omits the path for skills without sandbox files", () => {
    const result = formatAvailableSkillsSection([
      { description: "Inline only", hasFiles: false, name: "inline" },
    ]);

    expect(result?.split("\n").at(-1)).toBe("- inline: Inline only");
  });

  it("advertises an isolated skill root without the $HOME fallback when configured", () => {
    const skill = createTestSkill();
    const result = formatAvailableSkillsSection([skill], { skillRoot: "$EVE_SKILLS_DIR" });

    expect(result).toContain("`$EVE_SKILLS_DIR/<skill>/`");
    expect(result).not.toContain("$HOME");
    expect(result).toContain(
      "- test-skill: A test skill (path: $EVE_SKILLS_DIR/test-skill/SKILL.md)",
    );
  });

  it("always lists all skills in the menu regardless of activation state", () => {
    const s1 = createTestSkill({ logicalPath: "skills/skill-one/SKILL.md", name: "skill-one" });
    const s2 = createTestSkill({ logicalPath: "skills/skill-two/SKILL.md", name: "skill-two" });

    const result = formatAvailableSkillsSection([s1, s2]);

    expect(result).toContain("Available skills");
    expect(result).toContain("- skill-one: A test skill");
    expect(result).toContain("- skill-two: A test skill");
  });

  it("never includes active skill markdown content", () => {
    const skill = createTestSkill({ content: "# Full Instructions\nStep 1: Do this." });

    const result = formatAvailableSkillsSection([skill]);

    expect(result).toContain("Available skills");
    expect(result).toContain("- test-skill: A test skill");
    expect(result).not.toContain("Skill (test-skill)");
    expect(result).not.toContain("# Full Instructions");
  });

  it("does not emit an empty dynamic skills announcement on turn 1", () => {
    const draft: CallRecord = { historyState: {}, record: [] };
    const next = announce(draft, new Set(), dynamicSkillAnnouncements([]));
    expect(next.record).toEqual([]);
  });
});

describe("changedSkillAnnouncements", () => {
  const identity = { scope: "application:root", identity: "skills/deploy.ts" };
  const provenance = (revision: string): SkillLoadProvenance => ({ ...identity, revision });

  function load(
    callId: string,
    markdown: string | SkillLoadResultPart["output"],
    skillLoad?: SkillLoadProvenance,
  ): HarnessModelMessage[] {
    const result: SkillLoadResultPart = {
      output: typeof markdown === "string" ? { type: "text", value: markdown } : markdown,
      ...(skillLoad !== undefined && { skillLoad }),
      toolCallId: callId,
      toolName: "eve__skill",
      type: "tool-result",
    };
    return [
      {
        content: [
          {
            input: { name: "deploy" },
            toolCallId: callId,
            toolName: "eve__skill",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      {
        content: [result],
        role: "tool",
      },
    ];
  }

  function step(draft: CallRecord, revision: string, overrides: Partial<CatalogSkill> = {}) {
    const catalog = new Map<string, CatalogSkill>([
      [
        "deploy",
        {
          deferred: false,
          description: "Deploys",
          markdown: revision,
          name: "deploy",
          provenance: provenance(revision),
          ...overrides,
        },
      ],
    ]);
    return announce(draft, new Set(), changedSkillAnnouncements(catalog, draft.record));
  }

  const added = (before: CallRecord, after: CallRecord) =>
    after.record.slice(before.record.length).map(({ content }) => content);

  it("uses the loaded revision, not the truncated result text, to detect changes", () => {
    const markdown =
      "[Truncated by eve: tool result reduced during context compaction. Re-run the tool if you need the full output.]\n\nRelease procedure.";
    const draft: CallRecord = {
      historyState: {},
      record: load("call_1", markdown, provenance("v1")),
    };
    expect(added(draft, step(draft, "v1"))).toEqual([]);

    const changed = step(draft, "v2");
    expect(added(draft, changed)).toEqual([
      'Skill `deploy` changed since you loaded it. Load it again with eve__skill({ name: "deploy" }) before relying on it.',
    ]);
    expect(changed.record.slice(0, draft.record.length)).toEqual(draft.record);
    expect(added(changed, step(changed, "v2"))).toEqual([]);
  });

  it("does not fall back to an earlier proven load when the latest load is unproven", () => {
    const record = [...load("call_1", "v1", provenance("v1")), ...load("call_2", "v2")];
    const draft: CallRecord = { historyState: {}, record };
    expect(added(draft, step(draft, "v3"))).toEqual([]);
  });

  it("keeps the last successful load when a later load fails", () => {
    const record = [
      ...load("call_1", "v1", provenance("v1")),
      ...load("call_2", { type: "error-text", value: "This call was skipped." }),
    ];
    const draft: CallRecord = { historyState: {}, record };
    expect(added(draft, step(draft, "v2"))).toHaveLength(1);
  });

  it.each([
    ["a different source", { ...provenance("v2"), identity: "skills/deploy.md" }],
    ["a different scope", { ...provenance("v2"), scope: "application:another-agent" }],
    ["an unproven current skill", undefined],
  ])("does not ask to reload a same-name skill with %s", (_label, current) => {
    const draft: CallRecord = { historyState: {}, record: load("call_1", "v1", provenance("v1")) };
    expect(added(draft, step(draft, "v2", { provenance: current }))).toEqual([]);
  });

  it("goes quiet after a reload and speaks again on the next change", () => {
    const changed = step(
      { historyState: {}, record: load("call_1", "v1", provenance("v1")) },
      "v2",
    );
    const reloaded: CallRecord = {
      ...changed,
      record: [...changed.record, ...load("call_2", "v2", provenance("v2"))],
    };
    const quiet = step(reloaded, "v2");

    expect(added(reloaded, quiet)).toEqual([]);
    expect(added(quiet, step(quiet, "v3"))).toHaveLength(1);
  });
});
