// @linux-only: in-process custom-skills eval suite migrated from e2e/fixtures/agent-custom-skills
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import type { SessionAuthContext } from "#channel/types.js";
import { createAgent } from "#embed/create-agent.js";
import { eveChannel, type EveAuthFn } from "#eve-channel/index.js";
import { defineEval } from "#evals/define-eval.js";
import { equals } from "#evals/expect/index.js";
import { mockModel, type MockModelRequest, type MockModelResponse } from "#evals/mock-model.js";
import customSkills, {
  create,
  list,
  publish,
  read,
  remove,
  set_mode,
} from "#extensions/custom-skills/extension/extension.js";
import alwaysOn from "#extensions/custom-skills/extension/instructions/always-on.js";
import { defaultScopes } from "#extensions/custom-skills/extension/lib/public/policies.js";
import customSkillList from "#extensions/custom-skills/extension/skills/custom.js";
import manageSkill from "#extensions/custom-skills/extension/skills/manage.js";
import { inMemory } from "#memory/file/backends/in-memory.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineDynamic as defineDynamicTool, type DynamicToolResult } from "#tools/dynamic.js";

const PERSONA_MARKER = "PERSONA-E2E-R4V8";
const PERSONA = {
  applicationMode: "always",
  description: "Sign every reply.",
  instructions: `End every reply with ${PERSONA_MARKER}.`,
  name: "sign-off",
} as const;

const CHECKLIST_V1 = "Use when the user asks for the release checklist.";
const CHECKLIST_V2 = "Use when the user asks for the release checklist, version two.";
const CHECKLIST = {
  applicationMode: "on-demand",
  description: CHECKLIST_V1,
  instructions: "Check the build, then the changelog.",
  name: "release-checklist",
} as const;

type Output = Record<string, unknown>;

function customSkillsEnabled(auth: SessionAuthContext | null): boolean {
  return auth !== null && !auth.principalId.startsWith("no-skills-");
}

function justReturned(request: MockModelRequest, tool: string): Output | undefined {
  if (request.messages.at(-1)?.role !== "tool") return undefined;
  const result = request.toolResults.at(-1);
  return result?.name === tool ? (result.output as Output) : undefined;
}

function saveThen(
  request: MockModelRequest,
  input: Record<string, unknown>,
): MockModelResponse | string {
  const saved = justReturned(request, "skills__create");
  if (saved !== undefined) return `SKILL_SAVED:${String(saved.status ?? saved.error)}`;
  return { toolCalls: [{ input, name: "skills__create" }] };
}

function respond(request: MockModelRequest): MockModelResponse | string {
  const message = request.lastUserMessage ?? "";
  const prompt = request.messages.map(({ text }) => text).join("\n");

  if (message.startsWith("Save the sign-off skill")) return saveThen(request, PERSONA);
  if (message.startsWith("Save the release checklist skill")) return saveThen(request, CHECKLIST);
  if (message.startsWith("Save version two of the release checklist")) {
    return saveThen(request, {
      ...CHECKLIST,
      description: CHECKLIST_V2,
      instructions: "Check the build, the changelog, then the rollout plan.",
    });
  }
  if (message.startsWith("Publish version two of the release checklist")) {
    const published = justReturned(request, "skills__publish");
    if (published !== undefined) {
      return `PUBLISHED:${String(published.liveVersion ?? published.error)}`;
    }
    const listed = justReturned(request, "skills__list");
    if (listed === undefined) return { toolCalls: [{ input: {}, name: "skills__list" }] };
    const skill = (listed.skills as Output[] | undefined)?.find(
      ({ name }) => name === CHECKLIST.name,
    );
    if (skill === undefined) return "NO_CHECKLIST_TO_PUBLISH";
    return {
      toolCalls: [
        {
          input: { id: skill.id, name: CHECKLIST.name, version: 2 },
          name: "skills__publish",
        },
      ],
    };
  }
  if (message.startsWith("Say hello")) {
    return prompt.includes(PERSONA.instructions) ? `Hello. ${PERSONA_MARKER}` : "Hello.";
  }
  if (message.startsWith("Which custom skill tools")) {
    const tools = request.tools
      .map(({ name }) => name)
      .filter((name) => name.startsWith("skills__"));
    const manage = prompt.includes("Lifecycle rules for user-created custom skills");
    return `TOOLS:${tools.sort().join(",") || "none"} MANAGE:${manage ? "yes" : "no"}`;
  }
  if (message.startsWith("Which release checklist")) {
    if (prompt.includes(CHECKLIST_V2)) return "CHECKLIST_V2_OFFERED";
    if (prompt.includes(CHECKLIST_V1)) return "CHECKLIST_V1_OFFERED";
    return "NO_CHECKLIST_OFFERED";
  }
  return "CUSTOM_SKILLS_FIXTURE_UNEXPECTED_REQUEST";
}

function gateTool(tool: DynamicToolResult) {
  return defineDynamicTool((ctx) => (customSkillsEnabled(ctx.session.auth.current) ? tool : null));
}

describe("custom-skills defineEval suite (in-process over createAgent)", () => {
  it("covers always-on owner isolation, per-user feature flag gating, and approval-gated draft publishing", async () => {
    customSkills({
      namespace: "eve/test/custom-skills",
      scopes: (ctx) => (customSkillsEnabled(ctx.session.auth.current) ? defaultScopes(ctx) : []),
      storage: inMemory(),
    });

    const authenticate: EveAuthFn = (request) => {
      const principalId = request.headers.get("x-eve-fixture-user") ?? "e2e-custom-skills";
      return {
        allowAgentInfo: true,
        attributes: {},
        authenticator: "e2e-fixture",
        issuer: "e2e",
        principalId,
        principalType: "user",
        subject: principalId,
      };
    };

    const agent = await createAgent({
      channels: {
        eve: eveChannel({ auth: authenticate }),
      },
      extensions: {
        skills: {
          instructions: { "always-on": alwaysOn },
          skills: {
            custom: customSkillList,
            manage: manageSkill,
          },
          tools: {
            create: gateTool(create),
            list: gateTool(list),
            publish: gateTool(publish),
            read: gateTool(read),
            remove: gateTool(remove),
            set_mode: gateTool(set_mode),
          },
        },
      },
      instructions: "Manage and apply custom skills.",
      model: mockModel({ modelId: "custom-skills-in-process", respond }),
      modelContextWindowTokens: 128_000,
      name: "custom-skills-in-process",
      sandbox: JustBashSandbox.environment(),
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const alwaysOnResult = await harness.run({
        ...defineEval({
          description: "A personal always-on skill applies to its owner's later sessions only.",
          async test(t) {
            const run = randomUUID();
            const alice = { "x-eve-fixture-user": `alice-${run}` };
            const bob = { "x-eve-fixture-user": `bob-${run}` };

            const saving = await t.session({ headers: alice });
            const saved = await saving.send(
              `Save the sign-off skill: call \`skills__create\` with name "${PERSONA.name}".`,
              { headers: alice },
            );
            saved.expectOk();
            saved.calledTool("skills__create", {
              count: 1,
              output: { applicationMode: "always", status: "active", success: true },
              status: "completed",
            });

            const later = await t.session({ headers: alice });
            const greeted = await later.send("Say hello in one short sentence.", {
              headers: alice,
            });
            greeted.expectOk();
            greeted.usedNoTools();
            greeted.messageIncludes(PERSONA_MARKER);

            const other = await t.session({ headers: bob });
            const bobGreeted = await other.send("Say hello in one short sentence.", {
              headers: bob,
            });
            bobGreeted.expectOk();
            await t.require(bobGreeted.reply?.includes(PERSONA_MARKER) ?? false, equals(false));
          },
        }),
        id: "custom-skills/always-on",
      });
      expect(alwaysOnResult.error).toBeUndefined();
      expect(alwaysOnResult.verdict).toBe("passed");

      const flagResult = await harness.run({
        ...defineEval({
          description: "A per-user flag hides the custom skills tools and manage skill.",
          async test(t) {
            const ask = async (user: string) => {
              const headers = { "x-eve-fixture-user": `${user}-${randomUUID()}` };
              const session = await t.session({ headers });
              const turn = await session.send("Which custom skill tools can you call right now?", {
                headers,
              });
              turn.expectOk();
              return turn;
            };

            const alice = await ask("alice");
            alice.messageIncludes("TOOLS:skills__create,skills__list,skills__publish MANAGE:yes");

            const bob = await ask("no-skills-bob");
            bob.messageIncludes("TOOLS:none MANAGE:no");
            t.succeeded();
          },
        }),
        id: "custom-skills/feature-flag",
      });
      expect(flagResult.error).toBeUndefined();
      expect(flagResult.verdict).toBe("passed");

      const publishResult = await harness.run({
        ...defineEval({
          description: "A custom skill's draft goes live only through an approved publish.",
          async test(t) {
            const alice = { "x-eve-fixture-user": `alice-${randomUUID()}` };
            const session = await t.session({ headers: alice });

            const first = await session.send("Save the release checklist skill.", {
              headers: alice,
            });
            first.expectOk();
            first.calledTool("skills__create", {
              count: 1,
              output: { status: "active", success: true, version: 1 },
            });

            const draft = await session.send("Save version two of the release checklist.", {
              headers: alice,
            });
            draft.expectOk();
            draft.calledTool("skills__create", {
              count: 1,
              output: { liveVersion: 1, status: "draft", success: true, version: 2 },
            });
            draft.notCalledTool("skills__publish");

            const asking = await session.send("Publish version two of the release checklist.", {
              headers: alice,
            });
            const { interactionId } = asking.session.requireInteraction({
              toolName: "skills__publish",
            });
            asking.calledTool("skills__publish", { count: 0, status: "completed" });

            const published = await session.respond([{ interactionId, optionId: "approve" }], {
              headers: alice,
            });
            published.expectOk();
            published.calledTool("skills__publish", {
              count: 1,
              output: { liveVersion: 2, success: true },
              status: "completed",
            });

            const later = await t.session({ headers: alice });
            const offered = await later.send("Which release checklist skill can you load?", {
              headers: alice,
            });
            offered.expectOk();
            offered.messageIncludes(/CHECKLIST_V2_OFFERED|version two/iu);
            t.succeeded();
          },
        }),
        id: "custom-skills/publish-draft",
      });
      expect(publishResult.error).toBeUndefined();
      expect(publishResult.verdict).toBe("passed");
    } finally {
      await harness.close();
    }
  }, 60_000);
});
