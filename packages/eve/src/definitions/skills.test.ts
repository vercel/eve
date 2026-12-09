import { describe, expect, it } from "vitest";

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
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { evaluateValues } from "#definitions/harness/stack.js";
import {
  forgetSessionLive,
  installStack as installDefinitions,
  restoreStack as restoreDefinitions,
} from "#definitions/cached-slot.js";
import { DefaultSandbox } from "#sandbox/providers/default.js";
import { HostSandbox } from "#sandbox/providers/host.js";
import { modelSkillRootOf } from "./skills.js";

function sandbox(id: string) {
  const written: string[] = [];
  const removed: string[] = [];
  const state: { id: string; generation?: string } = { id };
  let opened = 0;
  let failingWrites = 0;
  let gate: Promise<void> = Promise.resolve();
  let queue: Promise<void> = Promise.resolve();
  const open = async () => {
    await gate;
    opened += 1;
    return {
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

  it("writes multiple dynamic skills in a single writeFiles call after removals settle and retries cleanly", async () => {
    const writeBatches: string[][] = [];
    const events: string[] = [];
    let removeGate: PromiseWithResolvers<void> | undefined;
    let alphaThrown: PromiseWithResolvers<void> | undefined;
    let failAlphaRemoval = false;
    let failFirstWrite = true;
    let queue: Promise<void> = Promise.resolve();
    const state: { id: string; generation?: string } = { id: "batch-box" };
    const open = async () => ({
      removePath: async ({ path }: { readonly path: string }) => {
        events.push(`rm:start:${path}`);
        if (failAlphaRemoval && path.endsWith("/alpha")) {
          failAlphaRemoval = false;
          alphaThrown?.resolve();
          throw new Error("rm alpha failed");
        }
        if (removeGate !== undefined && path.endsWith("/beta")) {
          await removeGate.promise;
        }
        events.push(`rm:done:${path}`);
      },
      run: async () => ({ exitCode: 0, stderr: "", stdout: "/home/user\n" }),
      writeFiles: async ({ files }: { readonly files: readonly { readonly path: string }[] }) => {
        events.push(`write:${files.length}`);
        if (failFirstWrite) {
          failFirstWrite = false;
          throw new Error("write failed");
        }
        writeBatches.push(files.map((file) => file.path));
      },
    });
    const access = {
      captureState: async () => ({ session: { ...state } }),
      get: async () => {
        await queue;
        return await open();
      },
      open,
      prepare(work?: (open: () => Promise<unknown>) => Promise<void>) {
        queue = queue.then(() => work?.(open));
      },
      settle: () => queue,
      stop: async () => {},
    };
    const alpha = {
      evaluate: () =>
        defineSkill({
          content: "# Alpha",
          description: "Alpha",
          files: { "references/a.md": "a" },
        }),
      logicalPath: "skills/alpha.ts",
      slug: "alpha",
      sourceId: "skills/alpha.ts",
    };
    const beta = {
      evaluate: () =>
        defineSkill({
          content: "# Beta",
          description: "Beta",
          files: { "references/b.md": "b" },
        }),
      logicalPath: "skills/beta.ts",
      slug: "beta",
      sourceId: "skills/beta.ts",
    };

    const ctx = session([alpha, beta]);
    ctx.set(SandboxKey, access as never);

    await contextStorage.run(ctx, () => evaluateValues(ctx, { conversation: [] }));
    await expect(access.settle()).rejects.toThrow("write failed");
    expect(writeBatches).toEqual([]);

    events.length = 0;
    failAlphaRemoval = true;
    alphaThrown = Promise.withResolvers<void>();
    removeGate = Promise.withResolvers<void>();
    queue = Promise.resolve();
    await contextStorage.run(ctx, () => installDefinitions(ctx));
    const failedPrepare = access.settle();
    let settledEarly = false;
    void failedPrepare.catch(() => {
      settledEarly = true;
      events.push("prepare:rejected");
    });
    await alphaThrown.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settledEarly).toBe(false);
    removeGate.resolve();
    await expect(failedPrepare).rejects.toThrow("rm alpha failed");
    expect(events).toContain("rm:done:/home/user/.agents/skills/beta");
    expect(events.indexOf("rm:done:/home/user/.agents/skills/beta")).toBeLessThan(
      events.indexOf("prepare:rejected"),
    );

    events.length = 0;
    removeGate = undefined;
    alphaThrown = undefined;
    queue = Promise.resolve();
    await contextStorage.run(ctx, () => installDefinitions(ctx));
    await access.settle();
    expect(writeBatches).toEqual([
      [
        "/home/user/.agents/skills/alpha/SKILL.md",
        "/home/user/.agents/skills/alpha/references/a.md",
        "/home/user/.agents/skills/beta/SKILL.md",
        "/home/user/.agents/skills/beta/references/b.md",
      ],
    ]);
    expect(events.lastIndexOf("rm:done:/home/user/.agents/skills/beta")).toBeLessThan(
      events.lastIndexOf("write:4"),
    );
  });

  it("bounds removal concurrency to 8 and halts before later chunks when an earlier chunk fails", async () => {
    let active = 0;
    let maxActive = 0;
    const removed: string[] = [];
    let failSkill2 = false;
    let failWrite = true;
    let queue: Promise<void> = Promise.resolve();
    const state = { id: "chunk-box" };
    const open = async () => ({
      removePath: async ({ path }: { readonly path: string }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        removed.push(path.split("/").at(-1)!);
        try {
          await Promise.resolve();
          if (failSkill2 && path.endsWith("/skill-2")) {
            failSkill2 = false;
            throw new Error("chunk 1 failure");
          }
        } finally {
          active -= 1;
        }
      },
      run: async () => ({ exitCode: 0, stderr: "", stdout: "/home/user\n" }),
      writeFiles: async () => {
        if (failWrite) throw new Error("block initial write");
      },
    });
    const access = {
      captureState: async () => ({ session: { ...state } }),
      get: async () => {
        await queue;
        return await open();
      },
      open,
      prepare(work?: (open: () => Promise<unknown>) => Promise<void>) {
        queue = queue.then(() => work?.(open));
      },
      settle: () => queue,
      stop: async () => {},
    };
    const many = Array.from({ length: 10 }, (_, i) => ({
      evaluate: () =>
        defineSkill({
          content: `# Skill ${i}`,
          description: `Skill ${i}`,
          files: { [`references/r${i}.md`]: `ref ${i}` },
        }),
      logicalPath: `skills/skill-${i}.ts`,
      slug: `skill-${i}`,
      sourceId: `skills/skill-${i}.ts`,
    }));

    const ctx = session(many);
    ctx.set(SandboxKey, access as never);
    await contextStorage.run(ctx, () => evaluateValues(ctx, { conversation: [] }));
    await access.settle().catch(() => undefined);

    removed.length = 0;
    maxActive = 0;
    failWrite = false;
    failSkill2 = true;
    queue = Promise.resolve();
    await contextStorage.run(ctx, () => installDefinitions(ctx));
    await expect(access.settle()).rejects.toThrow("chunk 1 failure");
    expect(maxActive).toBeLessThanOrEqual(8);
    expect(removed).toHaveLength(8);
    expect(removed).not.toContain("skill-8");
    expect(removed).not.toContain("skill-9");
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
