import { ContextContainer } from "#context/container.js";
import { SessionIdKey, SessionKey } from "#context/keys.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { defineSkill } from "#public/definitions/skill.js";
import { defineParentSandbox, defineSandbox } from "#public/definitions/sandbox.js";
import type { RuntimeSandboxRegistry } from "#runtime/sandbox/registry.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import type { SandboxEnvironment } from "#shared/sandbox-environment.js";

export function dynamicSkillSession(skills?: readonly object[]) {
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, `session-${Math.random()}`);
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: ctx.get(SessionIdKey),
  } as never);
  ctx.set(
    SessionAgentKey,
    fromCompiledBundle({
      graph: { nodesByNodeId: new Map() },
      resolvedAgent: {
        channels: [],
        definitions: (
          skills ?? [
            {
              logicalPath: "skills/policy.ts",
              evaluate: () =>
                defineSkill({
                  description: "The tenant policy.",
                  files: { "references/policy.md": "Policy reference.\n" },
                  content: "# Policy",
                }),
              slug: "policy",
              sourceId: "skills/policy.ts",
            },
          ]
        ).map((skill) => ({ ...skill, kind: "skill" })),
      },
      subagentRegistry: { dynamicResolvers: [], preparedTools: [], subagentsByName: new Map() },
      toolRegistry: { toolsByName: new Map() },
      turnAgent: {},
    } as never),
  );
  enterSessionProjection(ctx, undefined);
  return ctx;
}

export function sharedSandboxRegistries(environment: SandboxEnvironment) {
  const ownerDefinition = {
    environment,
    kind: "independent" as const,
    logicalPath: "sandbox.ts",
    revisionHash: "hash",
    selector: defineSandbox(() => environment.open()),
    sourceId: "sandbox",
    sourceKind: "module" as const,
  };
  const ownerRegistry: RuntimeSandboxRegistry = {
    sandbox: {
      definition: ownerDefinition,
      workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
    },
  };
  const childRegistry: RuntimeSandboxRegistry = {
    sandbox: {
      definition: {
        kind: "parent",
        logicalPath: "subagents/worker/sandbox.ts",
        revisionHash: "child-hash",
        selector: defineParentSandbox(),
        sourceId: "subagent-sandbox",
        sourceKind: "module",
      },
      inheritance: {
        definition: ownerDefinition,
        nodeId: "__root__",
        workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
      },
      workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
    },
  };
  return { childRegistry, ownerRegistry };
}
