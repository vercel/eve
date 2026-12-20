import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { defineState } from "#definitions/authoring/state.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { buildDirectoryHarness } from "#execution/catalog/directory-harness.js";
import { createSkillsHarness, createSkillsSearchSource } from "#execution/skills/harness.js";
import {
  createSubscriptionsHarness,
  createSubscriptionsSearchSource,
  type SubscriptionAccessSnapshot,
} from "#execution/subscriptions/harness.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { STOP_SUBSCRIPTION_TOOL, SUBSCRIBE_TOOL } from "#execution/subscriptions/tools.js";
import { defineHarness } from "#shared/harness-definition.js";
import type { CatalogSkill } from "#shared/step-catalog.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import { defineJsonSchema, UNSPECIFIED_INPUT_SCHEMA } from "#tools/schema.js";

const MODEL_OPTIONS = { modelId: "claude-sonnet-4-5", provider: "anthropic" } as const;

describe("standalone skillsHarness & subscriptionsHarness", () => {
  it("lists static skills, loads markdown with skill capability + provenance, keeps eve__skill sticky, and prunes deferred skill search hits fail-closed when eve__skill is deleted", async () => {
    const allowSkills = defineState<boolean>("skills-test/allow-skills", () => true);
    const activeSkills = new Map<string, CatalogSkill>([
      [
        "house-rules",
        {
          deferred: false,
          description: "Team response guidelines.",
          markdown: "# House Rules\nBe clear.",
          name: "house-rules",
          path: "$HOME/.agents/skills/house-rules/SKILL.md",
          provenance: {
            identity: "skills/house-rules/SKILL.md",
            revision: "rev-1",
            scope: '["application",null]',
          },
        },
      ],
      [
        "oncall-runbook",
        {
          deferred: true,
          description: "Escalation steps for oncall incidents.",
          markdown: "# Oncall Runbook\nPage primary.",
          name: "oncall-runbook",
          path: "$HOME/.agents/skills/oncall-runbook/SKILL.md",
        },
      ],
    ]);

    const skillGate = defineHarness({
      async selectTools(_ctx, below) {
        const lower = { ...(await below()) };
        if (!allowSkills.get()) delete lower[SKILL_TOOL_NAME];
        return lower;
      },
    });

    const skillsSource = createSkillsSearchSource({ skills: activeSkills });
    const skillsLayer = createSkillsHarness({
      skills: activeSkills,
      stickyStateKey: "skills-test/offered",
    });
    const directoryLayer = buildDirectoryHarness({
      prune: true,
      sources: [skillsSource],
      stickyStateKey: "skills-test/directory-offered",
    });

    const capabilities: { readonly kind: string; readonly name: string }[] = [];
    const observer = defineHarness({
      on: {
        "call.requested": (event) => {
          capabilities.push({
            kind: event.data.capability.kind,
            name: event.data.capability.name,
          });
        },
      },
    });

    const scripted = createScriptedModel(
      [
        { toolCall: { id: "s1", input: { query: "oncall" }, name: SEARCH_TOOL_NAME } },
        { toolCall: { id: "s2", input: { name: "house-rules" }, name: SKILL_TOOL_NAME } },
        "Turn 1 done.",
      ],
      MODEL_OPTIONS,
    );

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness([observer, skillGate, directoryLayer, skillsLayer]),
        model: scripted.model,
        name: "skills-harness-agent",
        tools: {
          clear_skills: defineTool({
            description: "Clear skills.",
            execute: async () => {
              activeSkills.clear();
              return "cleared";
            },
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
          revoke_skills: defineTool({
            description: "Revoke skill tool.",
            execute: async () => {
              allowSkills.update(() => false);
              return "revoked";
            },
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      sessionId: "skills-harness-1",
      storage: memory(),
    });

    const turn1 = await session.send("Load house rules and search oncall.");
    expect(turn1.settledTurn?.output).toBe("Turn 1 done.");
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name)).toContain(SKILL_TOOL_NAME);
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name)).toContain(SEARCH_TOOL_NAME);
    expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("Available skills");
    expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("house-rules");
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("oncall-runbook");
    expect(JSON.stringify(scripted.calls[2]?.prompt)).toContain("# House Rules");
    expect(capabilities).toEqual([
      { kind: "tool", name: SEARCH_TOOL_NAME },
      { kind: "skill", name: "house-rules" },
    ]);

    const history = await session.history();
    const skillResultMessage = history.find(
      (msg) =>
        msg.role === "tool" &&
        Array.isArray(msg.content) &&
        msg.content.some(
          (part) => part.type === "tool-result" && part.toolName === SKILL_TOOL_NAME,
        ),
    );
    const skillPart =
      skillResultMessage?.role === "tool" && Array.isArray(skillResultMessage.content)
        ? skillResultMessage.content.find(
            (part) => part.type === "tool-result" && part.toolName === SKILL_TOOL_NAME,
          )
        : undefined;
    expect(skillPart).toMatchObject({
      skillLoad: {
        identity: "skills/house-rules/SKILL.md",
        revision: "rev-1",
        scope: '["application",null]',
      },
    });

    const scriptedRevoke = createScriptedModel(
      [
        { toolCall: { id: "r1", input: {}, name: "revoke_skills" } },
        "Revoked.",
        { toolCall: { id: "r2", input: { query: "oncall" }, name: SEARCH_TOOL_NAME } },
        "Searched after revoke.",
      ],
      MODEL_OPTIONS,
    );

    const gatedSession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness([skillGate, directoryLayer, skillsLayer]),
        model: scriptedRevoke.model,
        name: "skills-revoke-agent",
        tools: {
          revoke_skills: defineTool({
            description: "Disable eve__skill.",
            execute: async () => {
              allowSkills.update(() => false);
              return { revoked: true };
            },
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      sessionId: "skills-harness-2",
      storage: memory(),
    });

    await gatedSession.send("Revoke skills.");
    const afterRevoke = await gatedSession.send("Search oncall after revoke.");
    expect(afterRevoke.settledTurn?.output).toBe("Searched after revoke.");
    expect((scriptedRevoke.calls[2]?.tools ?? []).map((t) => t.name)).toContain(SEARCH_TOOL_NAME);
    expect((scriptedRevoke.calls[2]?.tools ?? []).map((t) => t.name)).not.toContain(
      SKILL_TOOL_NAME,
    );
    expect(JSON.stringify(scriptedRevoke.calls[3]?.prompt.at(-1))).not.toContain("oncall-runbook");

    const stickySkills = new Map<string, CatalogSkill>([
      [
        "deploy",
        {
          deferred: false,
          description: "Deploy guide.",
          markdown: "# Deploy",
          name: "deploy",
        },
      ],
    ]);
    const stickyScripted = createScriptedModel(
      [{ toolCall: { id: "k1", input: {}, name: "drop_all" } }, "Dropped.", "Second turn."],
      MODEL_OPTIONS,
    );
    const stickySession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: createSkillsHarness({
          skills: stickySkills,
          stickyStateKey: "skills-test/sticky-offered",
        }),
        model: stickyScripted.model,
        name: "skills-sticky-agent",
        tools: {
          drop_all: defineTool({
            description: "Remove all skills.",
            execute: async () => {
              stickySkills.clear();
              return "empty";
            },
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      sessionId: "skills-harness-sticky",
      storage: memory(),
    });

    await stickySession.send("Drop all skills.");
    await stickySession.send("Continue.");
    expect((stickyScripted.calls[2]?.tools ?? []).map((t) => t.name)).toContain(SKILL_TOOL_NAME);
  });

  it("hides eve__skill when no skills exist and composes cleanly with flatToolsHarness and unlockOnSearchHarness under extends: false", async () => {
    const emptyScripted = createScriptedModel(["No skills here."], MODEL_OPTIONS);
    const emptySession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: createSkillsHarness({ skills: [], stickyStateKey: "skills-test/empty" }),
        model: emptyScripted.model,
        name: "empty-skills-agent",
      },
      sessionId: "skills-empty-1",
      storage: memory(),
    });
    await emptySession.send("Hello.");
    expect((emptyScripted.calls[0]?.tools ?? []).map((t) => t.name)).not.toContain(SKILL_TOOL_NAME);

    const flatSkills: readonly CatalogSkill[] = [
      { deferred: false, description: "Audit checklist.", markdown: "# Audit", name: "audit" },
    ];
    const flatToolsHarness = defineHarness({
      async selectTools(_ctx, below) {
        const lower = await below();
        return Object.fromEntries(
          Object.entries(lower).map(([name, tool]) => [
            name,
            { ...tool, visibility: "direct" as const },
          ]),
        );
      },
    });
    const flatScripted = createScriptedModel(
      [
        { toolCall: { id: "f1", input: {}, name: "hidden_calc" } },
        { toolCall: { id: "f2", input: { name: "audit" }, name: SKILL_TOOL_NAME } },
        "Flat done.",
      ],
      MODEL_OPTIONS,
    );
    const flatSession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: {
          replace: defineHarness({
            use: [
              flatToolsHarness,
              createSkillsHarness({ skills: flatSkills, stickyStateKey: "skills-test/flat" }),
            ],
          }),
        },
        model: flatScripted.model,
        name: "flat-skills-agent",
        tools: {
          hidden_calc: defineTool({
            deferred: true,
            description: "Hidden calculation.",
            execute: async () => ({ value: 7 }),
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      sessionId: "skills-flat-1",
      storage: memory(),
    });
    const flatRes = await flatSession.send("Run hidden calc and load audit.");
    expect(flatRes.settledTurn?.output).toBe("Flat done.");
    expect((flatScripted.calls[0]?.tools ?? []).map((t) => t.name).sort()).toEqual([
      SKILL_TOOL_NAME,
      "hidden_calc",
    ]);
    expect(JSON.stringify(flatScripted.calls[2]?.prompt)).toContain("# Audit");

    const unlocked = defineState<readonly string[]>("skills-test/unlocked-tools", () => []);
    const deferredSkills: readonly CatalogSkill[] = [
      {
        deferred: true,
        description: "Incident triage procedure.",
        markdown: "# Triage\nCheck logs.",
        name: "incident-triage",
      },
    ];
    const deferredSource = createSkillsSearchSource({ skills: deferredSkills });
    const unlockOnSearchHarness = defineHarness({
      tools: {
        search_capabilities: defineTool({
          description: "Unlock hidden tools and find deferred skills.",
          execute: async ({ query }: { readonly query: string }, ctx) => {
            const directory = ctx.toolDirectory!;
            const toolHits = await directory.list({ query, visibility: "deferred" });
            const names = toolHits.map((hit) => hit.name);
            unlocked.update((prev) => [...new Set([...prev, ...names])]);
            const skillHits = await deferredSource.search(query, {
              directory,
            });
            return { skills: skillHits, unlockedTools: names };
          },
          inputSchema: z.object({ query: z.string() }),
        }),
      },
      async selectTools(_ctx, below) {
        const lower = { ...(await below()) };
        for (const name of unlocked.get()) {
          if (lower[name] !== undefined) {
            lower[name] = { ...lower[name], visibility: "direct" };
          }
        }
        return lower;
      },
    });
    const unlockScripted = createScriptedModel(
      [
        { toolCall: { id: "u1", input: { query: "triage" }, name: "search_capabilities" } },
        { toolCall: { id: "u2", input: {}, name: "triage_alerts" } },
        { toolCall: { id: "u3", input: { name: "incident-triage" }, name: SKILL_TOOL_NAME } },
        "Unlock done.",
      ],
      MODEL_OPTIONS,
    );
    const unlockSession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: {
          replace: defineHarness({
            use: [
              unlockOnSearchHarness,
              createSkillsHarness({ skills: deferredSkills, stickyStateKey: "skills-test/unlock" }),
            ],
          }),
        },
        model: unlockScripted.model,
        name: "unlock-skills-agent",
        tools: {
          triage_alerts: defineTool({
            deferred: true,
            description: "Inspect active triage alerts.",
            execute: async () => ({ open: 2 }),
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      sessionId: "skills-unlock-1",
      storage: memory(),
    });
    const unlockRes = await unlockSession.send("Triage incidents.");
    expect(unlockRes.settledTurn?.output).toBe("Unlock done.");
    expect((unlockScripted.calls[0]?.tools ?? []).map((t) => t.name)).not.toContain(
      "triage_alerts",
    );
    expect((unlockScripted.calls[1]?.tools ?? []).map((t) => t.name)).toContain("triage_alerts");
    expect(JSON.stringify(unlockScripted.calls[3]?.prompt)).toContain("# Triage");
  });

  it("manages eve__subscribe / eve__subscription_stop, announces sources, searches events, keeps sticky state, and prunes hits fail-closed when eve__subscribe is deleted", async () => {
    const allowSubscriptions = defineState<boolean>("subs-test/allow-subs", () => true);
    let currentAccess: SubscriptionAccessSnapshot = {
      channels: [
        {
          definition: {
            catalog: () => [
              {
                description: "A check suite finished.",
                inputSchema: defineJsonSchema({
                  properties: { owner: { type: "string" } },
                  type: "object",
                }),
                name: "check_suite.completed",
              },
            ],
            onEvent: () => null,
          } as never,
          name: "github",
        } as never,
      ],
      connections: [],
      subagent: false,
    };

    const subsGate = defineHarness({
      async selectTools(_ctx, below) {
        const lower = { ...(await below()) };
        if (!allowSubscriptions.get()) {
          delete lower[SUBSCRIBE_TOOL];
          delete lower[STOP_SUBSCRIPTION_TOOL];
        }
        return lower;
      },
    });

    const subsSource = createSubscriptionsSearchSource({ access: () => currentAccess });
    const subsLayer = createSubscriptionsHarness({
      access: () => currentAccess,
      stickyStateKey: "subs-test/offered",
    });
    const directoryLayer = buildDirectoryHarness({
      prune: true,
      sources: [subsSource],
      stickyStateKey: "subs-test/directory-offered",
    });

    const scripted = createScriptedModel(
      [
        {
          toolCall: {
            id: "sub1",
            input: { query: "subscriptions__github__" },
            name: SEARCH_TOOL_NAME,
          },
        },
        { toolCall: { id: "sub2", input: {}, name: "revoke_subs" } },
        "Turn 1 done.",
        {
          toolCall: {
            id: "sub3",
            input: { query: "check_suite" },
            name: SEARCH_TOOL_NAME,
          },
        },
        "Turn 2 done.",
      ],
      MODEL_OPTIONS,
    );

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness([subsGate, directoryLayer, subsLayer]),
        model: scripted.model,
        name: "subs-harness-agent",
        tools: {
          revoke_subs: defineTool({
            description: "Revoke subscriptions.",
            execute: async () => {
              allowSubscriptions.update(() => false);
              return { revoked: true };
            },
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      sessionId: "subs-harness-1",
      storage: memory(),
    });

    const turn1 = await session.send("Search github events then revoke.");
    expect(turn1.settledTurn?.output).toBe("Turn 1 done.");
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name)).toContain(SUBSCRIBE_TOOL);
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name)).toContain(STOP_SUBSCRIPTION_TOOL);
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name)).toContain(SEARCH_TOOL_NAME);
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name)).not.toContain(CALL_TOOL_NAME);
    expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("Subscribable sources: github.");
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("check_suite.completed");

    const turn2 = await session.send("Search again after revocation.");
    expect(turn2.settledTurn?.output).toBe("Turn 2 done.");
    expect((scripted.calls[3]?.tools ?? []).map((t) => t.name)).toContain(SEARCH_TOOL_NAME);
    expect((scripted.calls[3]?.tools ?? []).map((t) => t.name)).not.toContain(SUBSCRIBE_TOOL);
    expect(JSON.stringify(scripted.calls[4]?.prompt.at(-1))).not.toContain("check_suite.completed");

    const emptySubsScripted = createScriptedModel(["No subs."], MODEL_OPTIONS);
    const emptySubsSession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: createSubscriptionsHarness({
          access: () => ({ channels: [], connections: [], subagent: false }),
          stickyStateKey: "subs-test/empty",
        }),
        model: emptySubsScripted.model,
        name: "empty-subs-agent",
      },
      sessionId: "subs-empty-1",
      storage: memory(),
    });
    await emptySubsSession.send("Hi.");
    expect((emptySubsScripted.calls[0]?.tools ?? []).map((t) => t.name)).not.toContain(
      SUBSCRIBE_TOOL,
    );

    const stickySubsScripted = createScriptedModel(
      [{ toolCall: { id: "st1", input: {}, name: "clear_sources" } }, "Cleared.", "Next turn."],
      MODEL_OPTIONS,
    );
    const stickySubsSession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: createSubscriptionsHarness({
          access: () => currentAccess,
          stickyStateKey: "subs-test/sticky-offered",
        }),
        model: stickySubsScripted.model,
        name: "sticky-subs-agent",
        tools: {
          clear_sources: defineTool({
            description: "Clear subscription sources.",
            execute: async () => {
              currentAccess = { channels: [], connections: [], subagent: false };
              return "cleared";
            },
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
        },
      },
      sessionId: "subs-sticky-1",
      storage: memory(),
    });
    await stickySubsSession.send("Clear sources.");
    await stickySubsSession.send("Check sticky.");
    expect((stickySubsScripted.calls[2]?.tools ?? []).map((t) => t.name)).toContain(SUBSCRIBE_TOOL);
  });

  it("derives allowed subscription connections contextually from finalized toolDirectory during approval evaluation without process-local state", async () => {
    const { decideApproval } = await import("#harness/tools.js");
    const { ContextContainer, contextStorage } = await import("#context/container.js");
    const { SessionIdKey, SessionKey } = await import("#context/keys.js");
    const { stackOf, stepCatalog } = await import("#definitions/harness/stack.js");
    const { enterSessionProjection } = await import("#harness/session-machine/current.js");
    const { EMPTY_TOOL_DIRECTORY } = await import("#shared/harness-definition.js");

    const seenAllowed: (readonly string[] | undefined)[] = [];
    const subHarness = createSubscriptionsHarness({
      access: (overrides) => {
        seenAllowed.push(
          overrides?.allowedConnections ? [...overrides.allowedConnections].sort() : undefined,
        );
        const linear = {
          approval: {
            prompt: () => "Approve Linear subscription?",
            request: () => ({ reason: "Linear policy denied", type: "denied" as const }),
          },
          connectionName: "linear",
          description: "Linear.",
          experimental_events: {},
          tools: undefined,
        };
        const allowed = overrides?.allowedConnections;
        return {
          channels: [],
          connections: (!allowed || allowed.has("linear") ? [linear] : []) as never,
          registry: {
            getClient: () => {
              throw new Error("no client");
            },
            getConnectionApproval: () => ({
              prompt: () => "Approve Linear subscription?",
              request: () => "user-approval" as const,
            }),
          } as never,
          subagent: false,
        };
      },
      stickyStateKey: "subs-test/contextual-approval",
    });

    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "subs-contextual-1");
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "subs-contextual-1",
    } as never);
    enterSessionProjection(ctx, undefined);

    const baseStack = stackOf([{ harness: subHarness, label: "subs" }]);
    const linearNamespaceLayer = {
      id: "test.linear-ns",
      label: "linear ns",
      resolveTools: async (_run: unknown, below: () => Promise<any>) => ({
        ...(await below()),
        lazySource: {
          describe: async () => undefined,
          list: async () => [],
          namespaces: [{ description: "Linear", kind: "connection" as const, name: "linear" }],
        },
      }),
    };
    const catalog = await contextStorage.run(ctx, () =>
      stepCatalog({
        config: {
          harness: {
            ...baseStack,
            layers: [...baseStack.layers, linearNamespaceLayer],
          },
        },
        ctx,
        finalReplyOnly: false,
        session: {},
      }),
    );
    const subscribeDef = catalog.get(SUBSCRIBE_TOOL)!;
    expect(subscribeDef).toBeDefined();

    const linearDir = {
      ...EMPTY_TOOL_DIRECTORY,
      namespaces: [{ description: "Linear", kind: "connection" as const, name: "linear" }],
    };
    const restrictedDir = {
      ...EMPTY_TOOL_DIRECTORY,
      namespaces: [{ description: "Slack", kind: "connection" as const, name: "slack" }],
    };

    const allowedDecision = await contextStorage.run(ctx, () =>
      decideApproval(subscribeDef, {
        callId: "c-allow",
        input: { event: "issue.created", input: {}, source: "linear", ttlMs: 60_000 },
        toolDirectory: linearDir,
      }),
    );
    expect(allowedDecision).toMatchObject({ denied: true, reason: "Linear policy denied" });

    const filteredDecision = await contextStorage.run(ctx, () =>
      decideApproval(subscribeDef, {
        callId: "c-filter",
        input: { event: "issue.created", input: {}, source: "linear", ttlMs: 60_000 },
        toolDirectory: restrictedDir,
      }),
    );
    expect(filteredDecision.denied).toBe(false);
    expect(seenAllowed).toContainEqual(["linear"]);
    expect(seenAllowed).toContainEqual(["slack"]);
  });
});
