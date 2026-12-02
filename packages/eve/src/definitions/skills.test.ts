import { afterEach, describe, expect, it } from "vitest";

import {
  beforeModelCall,
  callSkills,
  evaluationError,
  definitionSession,
} from "#internal/testing/definition-session.js";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SandboxKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { defineSkill } from "#public/definitions/skill.js";
import { defineParentSandbox, defineSandbox } from "#public/definitions/sandbox.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { evaluateValues } from "#definitions/step.js";
import { installDefinitions, restoreDefinitions } from "./kernel.js";
import { DefaultSandbox } from "#sandbox/providers/default.js";
import { HostSandbox } from "#sandbox/providers/host.js";
import { modelSkillRootOf } from "./skills.js";
import { forgetSessionLive } from "#definitions/state.js";
import { ensureSandboxAccess } from "#execution/sandbox/ensure.js";
import { shutdownActiveSandboxConnections } from "#execution/sandbox/active-connections.js";
import { mockSandbox } from "#internal/testing/mocks/mock-sandbox.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { withBundledCompiledArtifacts } from "#runtime/loaders/bundled-artifacts.js";
import type { RuntimeSandboxRegistry } from "#runtime/sandbox/registry.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import type { SandboxState } from "#sandbox/state.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import { SandboxSessionGoneError } from "#shared/sandbox-session-gone-error.js";

function sandbox(id: string) {
  const written: string[] = [];
  const removed: string[] = [];
  const textFiles = new Map<string, string>();
  const state: { id: string; generation?: string } = { id };
  let opened = 0;
  let failingWrites = 0;
  let gate: Promise<void> = Promise.resolve();
  let queue: Promise<void> = Promise.resolve();
  const open = async () => {
    await gate;
    opened += 1;
    return {
      readTextFile: async ({ path }: { readonly path: string }) => textFiles.get(path) ?? null,
      removePath: async ({ path }: { readonly path: string }) => {
        removed.push(path);
      },
      run: async () => ({ exitCode: 0, stderr: "", stdout: "/home/user\n" }),
      writeFiles: async ({ files }: { readonly files: readonly { readonly path: string }[] }) => {
        if (failingWrites > 0) {
          failingWrites -= 1;
          throw new Error("disk full");
        }
        written.push(...files.map((file) => file.path));
      },
      writeTextFile: async ({
        content,
        path,
      }: {
        readonly content: string;
        readonly path: string;
      }) => {
        textFiles.set(path, content);
      },
    };
  };
  return {
    access: {
      captureState: async () => ({ session: { ...state } }),
      get: async () => {
        await queue;
        return await open();
      },
      open,
      prepare(work?: (open: () => Promise<unknown>) => Promise<void>) {
        queue = queue.then(() => work?.(open)).catch(() => undefined);
      },
      settle: () => queue,
      stop: async () => {},
    },
    failNextWrite() {
      failingWrites += 1;
    },
    hold() {
      let release!: () => void;
      gate = new Promise((resolve) => {
        release = resolve;
      });
      return release;
    },
    get opened() {
      return opened;
    },
    removed,
    state,
    written,
  };
}

async function step(
  ctx: ContextContainer,
  box: ReturnType<typeof sandbox>,
  work: () => Promise<unknown>,
): Promise<void> {
  await contextStorage.run(ctx, work);
  await box.access.settle();
}

const policySkill = (slug: string, reference: string) => ({
  logicalPath: `skills/${slug}.ts`,
  evaluate: () => ({
    policy: defineSkill({
      description: `The ${slug} policy.`,
      files: { [`references/${reference}.md`]: "Policy reference.\n" },
      content: "# Policy",
    }),
  }),
  slug,
  sourceId: `skills/${slug}.ts`,
});

function session(skills?: readonly object[]) {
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

const PACKAGE = [
  "/home/user/.agents/skills/policy/SKILL.md",
  "/home/user/.agents/skills/policy/references/policy.md",
];

describe("dynamic skill files", () => {
  it("returns before the sandbox opens, and writes the files once it does", async () => {
    const ctx = session();
    const box = sandbox("box");
    ctx.set(SandboxKey, box.access as never);
    const release = box.hold();

    await contextStorage.run(ctx, () => evaluateValues(ctx, { conversation: [] }));

    expect((await callSkills(ctx)).get("policy")?.markdown).toBe("# Policy");
    expect(box.written).toEqual([]);
    release();
    await box.access.settle();
    expect(box.written).toEqual(PACKAGE);
  });

  it("never opens the sandbox for a markdown-only skill", async () => {
    const ctx = session([
      {
        evaluate: () => defineSkill({ description: "The tenant policy.", content: "# Policy" }),
        logicalPath: "skills/policy.ts",
        slug: "policy",
        sourceId: "skills/policy.ts",
      },
    ]);
    const box = sandbox("box");
    ctx.set(SandboxKey, box.access as never);

    await step(ctx, box, () => evaluateValues(ctx, { conversation: [] }));

    expect(box.opened).toBe(0);
  });

  it("writes a rendered file to a sandbox created later, by a process that didn't build it", async () => {
    const ctx = session();
    const first = sandbox("first");
    ctx.set(SandboxKey, first.access as never);
    await step(ctx, first, () => evaluateValues(ctx, { conversation: [] }));
    expect(first.written).toEqual(PACKAGE);

    await step(ctx, first, () => installDefinitions(ctx));
    expect(first.written).toEqual(PACKAGE);

    forgetSessionLive(ctx.get(SessionIdKey)!);
    const next = sandbox("next");
    ctx.set(SandboxKey, next.access as never);
    await step(ctx, next, async () => {
      await restoreDefinitions(ctx);
      await installDefinitions(ctx);
    });
    expect(next.written).toEqual(PACKAGE);
  });

  it("writes the package again on the next step after a failed write", async () => {
    const ctx = session();
    const box = sandbox("box");
    ctx.set(SandboxKey, box.access as never);
    box.failNextWrite();

    await step(ctx, box, () => evaluateValues(ctx, { conversation: [] }));
    expect(box.written).toEqual([]);

    await step(ctx, box, () => installDefinitions(ctx));
    expect(box.written).toEqual(PACKAGE);
  });

  it("writes the package again into a sandbox recreated under the same provider state", async () => {
    const ctx = session();
    const box = sandbox("box");
    ctx.set(SandboxKey, box.access as never);
    await step(ctx, box, () => evaluateValues(ctx, { conversation: [] }));
    expect(box.written).toEqual(PACKAGE);

    box.state.generation = "recreated";
    await step(ctx, box, () => installDefinitions(ctx));
    expect(box.written).toEqual([...PACKAGE, ...PACKAGE]);

    await step(ctx, box, () => installDefinitions(ctx));
    expect(box.written).toEqual([...PACKAGE, ...PACKAGE]);
  });

  it("writes the files of the skill whose metadata the model sees when two name it", async () => {
    const ctx = session([policySkill("first", "first"), policySkill("second", "second")]);
    const box = sandbox("box");
    ctx.set(SandboxKey, box.access as never);
    await step(ctx, box, () => evaluateValues(ctx, { conversation: [] }));

    expect([...(await callSkills(ctx)).values()].map((skill) => skill.description)).toEqual([
      "The first policy.",
    ]);
    expect(box.written).toEqual([
      "/home/user/.agents/skills/policy/SKILL.md",
      "/home/user/.agents/skills/policy/references/first.md",
    ]);
  });
});

const skill = (description = "The tenant policy.") =>
  defineSkill({ description, content: "# Policy" });

describe("dynamic skill names", () => {
  it.each([
    ["names one skill after its file", undefined, () => skill(), ["policy"]],
    ["names a map's skills after their keys", undefined, () => ({ "2fa": skill() }), ["2fa"]],
    [
      "prefixes an extension's map keys with its namespace",
      "tracker",
      () => ({ triage: skill() }),
      ["tracker__triage"],
    ],
  ])("%s", async (_name, extensionNamespace, evaluate, expected) => {
    const { ctx } = definitionSession({
      skills: [{ evaluate, extensionNamespace, slug: "policy" }],
    });
    await beforeModelCall(ctx);
    expect([...(await callSkills(ctx)).keys()]).toEqual(expected);
  });

  it.each([
    ["an illegal name", () => ({ "policy!": skill() }), 'illegal skill name "policy!"'],
    ["eve's namespace", () => ({ eve__policy: skill() }), 'reserved skill name "eve__policy"'],
  ])("rejects %s", async (_name, evaluate, message) => {
    const { ctx } = definitionSession({ skills: [{ evaluate, slug: "policy" }] });
    expect(await evaluationError(ctx)).toContain(message);
  });

  it("overrides an authored skill of the same name", async () => {
    const { ctx } = definitionSession({
      authoredSkills: [
        { description: "The authored policy.", content: "# Authored", name: "policy" },
      ],
      skills: [{ evaluate: () => skill("The dynamic policy."), slug: "policy" }],
    });
    await beforeModelCall(ctx);

    expect((await callSkills(ctx)).get("policy")?.description).toBe("The dynamic policy.");
  });
});

describe("dynamic skill files after a change", () => {
  it("replaces files when an earlier definition starts offering the same skill", async () => {
    let offered = false;
    const first = policySkill("first", "first");
    const ctx = session([
      { ...first, evaluate: () => (offered ? first.evaluate() : null) },
      policySkill("second", "second"),
    ]);
    const box = sandbox("box");
    ctx.set(SandboxKey, box.access as never);
    await step(ctx, box, () => evaluateValues(ctx, { conversation: [] }));
    expect((await callSkills(ctx)).get("policy")?.description).toBe("The second policy.");

    const before = box.written.length;
    offered = true;
    await step(ctx, box, () => evaluateValues(ctx, { conversation: [] }));

    expect((await callSkills(ctx)).get("policy")?.description).toBe("The first policy.");
    expect(box.written.slice(before)).toEqual([
      "/home/user/.agents/skills/policy/SKILL.md",
      "/home/user/.agents/skills/policy/references/first.md",
    ]);
  });

  it("removes a withdrawn package from the sandbox", async () => {
    let offered = true;
    const ctx = session([
      {
        evaluate: () =>
          offered
            ? defineSkill({
                description: "The tenant policy.",
                files: { "references/policy.md": "Policy reference.\n" },
                content: "# Policy",
              })
            : null,
        logicalPath: "skills/policy.ts",
        slug: "policy",
        sourceId: "skills/policy.ts",
      },
    ]);
    const box = sandbox("box");
    ctx.set(SandboxKey, box.access as never);
    await step(ctx, box, () => evaluateValues(ctx, { conversation: [] }));

    const before = box.removed.length;
    offered = false;
    await step(ctx, box, () => evaluateValues(ctx, { conversation: [] }));

    expect(box.removed.slice(before)).toEqual(["/home/user/.agents/skills/policy"]);
  });

  it("keeps a package's files until the skill is withdrawn, not when it stops returning them", async () => {
    let files = true;
    let offered = true;
    const ctx = session([
      {
        evaluate: () =>
          offered
            ? defineSkill({
                description: "The tenant policy.",
                ...(files && { files: { "references/policy.md": "Policy reference.\n" } }),
                content: "# Policy",
              })
            : null,
        logicalPath: "skills/policy.ts",
        slug: "policy",
        sourceId: "skills/policy.ts",
      },
    ]);
    const box = sandbox("box");
    ctx.set(SandboxKey, box.access as never);
    await step(ctx, box, () => evaluateValues(ctx, { conversation: [] }));

    const before = box.removed.length;
    files = false;
    await step(ctx, box, () => evaluateValues(ctx, { conversation: [] }));

    expect(box.removed.slice(before)).toEqual([]);

    offered = false;
    await step(ctx, box, () => evaluateValues(ctx, { conversation: [] }));
    expect(box.removed.slice(before)).toEqual(["/home/user/.agents/skills/policy"]);
  });

  it("doesn't remove a withdrawn package from a sandbox that never received it", async () => {
    let offered = true;
    const ctx = session([
      {
        evaluate: () =>
          offered
            ? defineSkill({
                description: "The tenant policy.",
                files: { "references/policy.md": "Policy reference.\n" },
                content: "# Policy",
              })
            : null,
        logicalPath: "skills/policy.ts",
        slug: "policy",
        sourceId: "skills/policy.ts",
      },
    ]);
    const first = sandbox("first");
    ctx.set(SandboxKey, first.access as never);
    await step(ctx, first, () => evaluateValues(ctx, { conversation: [] }));

    const next = sandbox("next");
    ctx.set(SandboxKey, next.access as never);
    offered = false;
    await step(ctx, next, () => evaluateValues(ctx, { conversation: [] }));

    expect(next.removed).toEqual([]);
  });

  it("advertises $EVE_SKILLS_DIR for HostSandbox agents and their inheriting subagents, and $HOME/.agents/skills otherwise", () => {
    const hostEnv = HostSandbox.environment();
    const defaultEnv = DefaultSandbox.environment();
    const containerWith = (bundle: object) => {
      const ctx = new ContextContainer();
      ctx.set(SessionAgentKey, fromCompiledBundle(bundle as never));
      return ctx;
    };

    const hostRoot = containerWith({
      graph: { root: { sandboxRegistry: { sandbox: null } } },
      resolvedAgent: { sandbox: { environment: hostEnv, kind: "independent" } },
    });
    const defaultRoot = containerWith({
      graph: {},
      resolvedAgent: { sandbox: { environment: defaultEnv, kind: "independent" } },
    });
    const hostSubagent = containerWith({
      graph: {
        root: {
          sandboxRegistry: {
            sandbox: {
              definition: { kind: "parent" },
              inheritance: { definition: { environment: hostEnv, kind: "independent" } },
            },
          },
        },
      },
      resolvedAgent: { sandbox: { kind: "parent" } },
    });

    expect(modelSkillRootOf(hostRoot)).toBe("$EVE_SKILLS_DIR");
    expect(modelSkillRootOf(hostSubagent)).toBe("$EVE_SKILLS_DIR");
    expect(modelSkillRootOf(defaultRoot)).toBe("$HOME/.agents/skills");
  });
});

function recreatableNamedSandbox() {
  const sandboxes: ReturnType<typeof mockSandbox>[] = [];
  const active = new Map<string, ReturnType<typeof mockSandbox>>();
  let resumes = 0;
  const connect = (sandbox: ReturnType<typeof mockSandbox>) => ({
    ...sandbox.connection,
    close: async () => {},
  });
  const environment = defineSandboxProvider({
    name: "recreatable",
    environment: () => ({
      onSessionEnd: async () => {},
      prepare: async () => null,
      async resume(_context, _artifact, state: Readonly<{ readonly name: string }>) {
        resumes += 1;
        const current = active.get(state.name);
        if (current === undefined) {
          throw new SandboxSessionGoneError(`Sandbox "${state.name}" no longer exists.`);
        }
        return connect(current);
      },
      async start(context) {
        const name = `sandbox-${context.session.id}`;
        let current = active.get(name);
        if (current === undefined) {
          current = mockSandbox({
            commands: {
              [`printf '%s\\n' "$HOME"`]: { exitCode: 0, stderr: "", stdout: "/home/user\n" },
            },
          });
          sandboxes.push(current);
          active.set(name, current);
        }
        return { connection: connect(current), state: { name } };
      },
    }),
  }).environment();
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
  const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
  const artifacts = {
    manifest: {} as never,
    moduleMap: {} as never,
    sandboxPreparedArtifacts: createSandboxPreparedArtifactsManifest([
      { artifact: null, nodeId: "__root__", providerName: "recreatable" },
    ]),
  };
  return {
    artifacts,
    childRegistry,
    compiledArtifactsSource,
    deleteOutsideEve(sessionId: string) {
      active.delete(`sandbox-${sessionId}`);
    },
    ownerRegistry,
    get resumes() {
      return resumes;
    },
    sandboxes,
  };
}

describe("dynamic skill files across recreated shared sandboxes", () => {
  afterEach(() => shutdownActiveSandboxConnections());

  it.each(["workflow step", "defineParentSandbox() child", "parent"] as const)(
    "reinstalls dynamic skill files before use after %s recreates the sandbox",
    async (recreator) => {
      const harness = recreatableNamedSandbox();
      await withBundledCompiledArtifacts(harness.artifacts, async () => {
        const ctx = session();
        const sessionId = ctx.get(SessionIdKey)!;
        let state: SandboxState | null = null;

        const openOwnerTurn = async () => {
          const access = await ensureSandboxAccess({
            compiledArtifactsSource: harness.compiledArtifactsSource,
            nodeId: "__root__",
            registry: harness.ownerRegistry,
            sessionId,
            state,
          });
          ctx.setVirtualContext(SandboxKey, access);
          return access;
        };

        const first = await openOwnerTurn();
        await contextStorage.run(ctx, () => evaluateValues(ctx, { conversation: [] }));
        await first.settle();
        state = await first.captureState();
        await first.release();

        expect(harness.sandboxes).toHaveLength(1);
        expect(harness.sandboxes[0]!.files.get(PACKAGE[1]!)).toBe("Policy reference.\n");

        harness.deleteOutsideEve(sessionId);

        if (recreator === "workflow step") {
          const borrowed = await ensureSandboxAccess({
            compiledArtifactsSource: harness.compiledArtifactsSource,
            nodeId: "__root__",
            ownsSandbox: false,
            registry: harness.ownerRegistry,
            sessionId,
            shutdownTracking: "none",
            state,
          });
          const box = await borrowed.get();
          await box!.writeTextFile({ content: "hello", path: "staged.txt" });
          await borrowed.release();
          expect(harness.sandboxes).toHaveLength(2);
          expect(harness.sandboxes[1]!.files.get(PACKAGE[1]!)).toBeUndefined();
        } else if (recreator === "defineParentSandbox() child") {
          const child = await ensureSandboxAccess({
            compiledArtifactsSource: harness.compiledArtifactsSource,
            nodeId: "subagent:worker",
            ownsSandbox: false,
            registry: harness.childRegistry,
            sessionId,
            state,
          });
          const box = await child.get();
          await box!.writeTextFile({ content: "from-child", path: "child.txt" });
          await child.release();
          expect(harness.sandboxes).toHaveLength(2);
          expect(harness.sandboxes[1]!.files.get(PACKAGE[1]!)).toBeUndefined();
        }

        const resumesBefore = harness.resumes;
        const next = await openOwnerTurn();
        await contextStorage.run(ctx, () => installDefinitions(ctx));
        await next.settle();
        expect(harness.resumes).toBe(resumesBefore);

        const resumed = await next.get();
        expect(await resumed!.readTextFile({ path: PACKAGE[1]! })).toBe("Policy reference.\n");
        state = await next.captureState();
        await next.release();

        const writesAfterReinstall = harness.sandboxes[1]!.writes.length;
        const later = await openOwnerTurn();
        await contextStorage.run(ctx, () => installDefinitions(ctx));
        await later.settle();
        const again = await later.get();
        expect(await again!.readTextFile({ path: PACKAGE[1]! })).toBe("Policy reference.\n");
        expect(harness.sandboxes[1]!.writes).toHaveLength(writesAfterReinstall);
        await later.release();
      });
    },
  );

  it("reinstalls after a cold process restart even when the recreated sandbox has a static skill of the same name", async () => {
    const harness = recreatableNamedSandbox();
    await withBundledCompiledArtifacts(harness.artifacts, async () => {
      const ctx = session();
      const sessionId = ctx.get(SessionIdKey)!;
      const openOwnerTurn = async (state: SandboxState | null) => {
        const access = await ensureSandboxAccess({
          compiledArtifactsSource: harness.compiledArtifactsSource,
          nodeId: "__root__",
          registry: harness.ownerRegistry,
          sessionId,
          state,
        });
        ctx.setVirtualContext(SandboxKey, access);
        return access;
      };

      const first = await openOwnerTurn(null);
      await contextStorage.run(ctx, () => evaluateValues(ctx, { conversation: [] }));
      await first.settle();
      const state = await first.captureState();
      await first.release();

      harness.deleteOutsideEve(sessionId);
      const borrowed = await ensureSandboxAccess({
        compiledArtifactsSource: harness.compiledArtifactsSource,
        nodeId: "__root__",
        ownsSandbox: false,
        registry: harness.ownerRegistry,
        sessionId,
        shutdownTracking: "none",
        state,
      });
      const fresh = await borrowed.get();
      await fresh!.writeTextFile({ content: "# Policy", path: PACKAGE[0]! });
      await borrowed.release();

      forgetSessionLive(sessionId);
      const next = await openOwnerTurn(state);
      await contextStorage.run(ctx, async () => {
        await restoreDefinitions(ctx);
        await installDefinitions(ctx);
      });
      await next.settle();

      const resumed = await next.get();
      expect(await resumed!.readTextFile({ path: PACKAGE[1]! })).toBe("Policy reference.\n");
      await next.release();
    });
  });
});
