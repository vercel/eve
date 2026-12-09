// @linux-only: exercises HostSandbox, which requires a POSIX host
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { type ContextContainer, contextStorage } from "#context/container.js";
import { SandboxKey, SessionIdKey } from "#context/keys.js";
import { buildAgentGraph } from "#compiler/build-agent-graph.js";
import { fromAgentGraph } from "#definitions/compiled-agent.js";
import { evaluateValues } from "#definitions/harness/stack.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createSession } from "#hosts/local/dev-session.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { defineParentSandbox } from "#public/definitions/sandbox.js";
import { defineSkill } from "#public/definitions/skill.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { withBundledCompiledArtifacts } from "#runtime/loaders/bundled-artifacts.js";
import { defineSandboxProvider, type SandboxConnection } from "#sandbox/provider.js";
import { shutdownActiveSandboxConnections } from "#sandbox/runtime/active-connections.js";
import { createHostSandboxProvider } from "#sandbox/runtime/bindings/host.js";
import { ensureSandboxAccess } from "#sandbox/runtime/ensure.js";
import {
  getConnectionFastPaths,
  withConnectionFastPaths,
} from "#sandbox/runtime/internal-shell.js";
import type { SandboxState } from "#sandbox/state.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import { textStreamResult, toolCallStreamResult } from "#testing/approval-resume.js";
import {
  dynamicSkillSession as session,
  sharedSandboxRegistries,
} from "#testing/dynamic-skill-session.js";

async function hostSharedSandbox() {
  const appRoot = await mkdtemp(join(tmpdir(), "eve-dynamic-skills-"));
  const host = createHostSandboxProvider();
  const hostArtifact = await host.prepare({ isEmpty: true } as never);
  const reads: string[] = [];
  const internalOutputs: { readonly command: string; readonly bytes: number }[] = [];
  const observe = (connection: SandboxConnection) => {
    const readFile = connection.readFile.bind(connection);
    connection.readFile = async (options) => {
      reads.push(options.path);
      return await readFile(options);
    };
    const paths = getConnectionFastPaths(connection);
    const runFast = paths?.runFast;
    if (paths === undefined || runFast === undefined) {
      throw new Error("The host sandbox has no internal shell.");
    }
    withConnectionFastPaths(connection, {
      ...paths,
      async runFast(options) {
        const result = await runFast(options);
        internalOutputs.push({
          bytes: Buffer.byteLength(result.stdout),
          command: options.command,
        });
        return result;
      },
    });
    return connection;
  };
  const environment = defineSandboxProvider({
    name: "shared-host",
    environment: () => ({
      onSessionEnd: async () => {},
      prepare: async () => null,
      async resume(context, _artifact, state: Readonly<{ readonly host: never }>) {
        return observe(await host.resume(context, hostArtifact, state.host));
      },
      async start(context) {
        const started = await host.start(context, { cwd: appRoot }, hostArtifact);
        return { connection: observe(started.connection), state: { host: started.state } };
      },
    }),
  }).environment();
  const { childRegistry, ownerRegistry } = sharedSandboxRegistries(environment);
  const artifacts = {
    manifest: {} as never,
    moduleMap: {} as never,
    sandboxPreparedArtifacts: createSandboxPreparedArtifactsManifest([
      { artifact: null, nodeId: "__root__", providerName: "shared-host" },
    ]),
  };
  const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
  const files = async (predicate: (path: string) => boolean): Promise<string[]> =>
    (await readdir(appRoot, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter(predicate)
      .sort();
  const turn = async (input: {
    readonly ctx: ContextContainer;
    readonly owner: boolean;
    readonly sandboxSessionId: string;
    readonly state: SandboxState | null;
  }): Promise<SandboxState> => {
    const access = await ensureSandboxAccess({
      appRoot,
      compiledArtifactsSource,
      nodeId: input.owner ? "__root__" : "subagent:worker",
      ...(!input.owner && { ownsSandbox: false }),
      registry: input.owner ? ownerRegistry : childRegistry,
      sessionId: input.sandboxSessionId,
      state: input.state,
    });
    input.ctx.setVirtualContext(SandboxKey, access);
    await contextStorage.run(input.ctx, () => evaluateValues(input.ctx, { conversation: [] }));
    await access.settle();
    await access.get();
    await access.settle();
    const state = await access.captureState();
    await access.release();
    return state;
  };
  return {
    appRoot,
    artifacts,
    async cleanup() {
      await shutdownActiveSandboxConnections();
      await rm(appRoot, { force: true, recursive: true });
    },
    files,
    internalOutputs,
    manifests: async () =>
      await files((path) => posix.basename(path).startsWith(".eve-dynamic-skills")),
    reads,
    turn,
  };
}

function toolOutputsFrom(options: LanguageModelV4CallOptions): string[] {
  return options.prompt.flatMap((message) =>
    message.role === "tool"
      ? message.content.map((part) =>
          "output" in part ? JSON.stringify(part.output) : JSON.stringify(part),
        )
      : [],
  );
}

const fooSkill = (variant: string) => ({
  evaluate: () =>
    defineSkill({
      description: `Foo variant ${variant}.`,
      files: { "references/foo.md": `Foo reference ${variant}.\n` },
      content: `# Foo ${variant}`,
    }),
  logicalPath: "skills/foo.ts",
  slug: "foo",
  sourceId: "skills/foo.ts",
});

describe("dynamic skill files in a real host sandbox", () => {
  it("reads at most 1 MiB + 1 bytes of an oversized manifest through the sandbox shell and reinstalls", async () => {
    const harness = await hostSharedSandbox();
    try {
      await withBundledCompiledArtifacts(harness.artifacts, async () => {
        const ctx = session();
        const sandboxSessionId = ctx.get(SessionIdKey)!;
        const state = await harness.turn({ ctx, owner: true, sandboxSessionId, state: null });

        const manifests = await harness.manifests();
        expect(manifests).toHaveLength(1);
        const manifestPath = manifests[0]!;
        const [policyFile] = await harness.files((path) =>
          path.endsWith("/skills/policy/references/policy.md"),
        );
        expect(await readFile(policyFile!, "utf8")).toBe("Policy reference.\n");
        const oversized = JSON.stringify({
          ...JSON.parse(await readFile(manifestPath, "utf8")),
          padding: "x".repeat(2 * 1024 * 1024),
        });
        await writeFile(manifestPath, oversized);
        const installedBefore = (await stat(policyFile!)).ino;
        harness.reads.length = 0;
        harness.internalOutputs.length = 0;

        await harness.turn({ ctx, owner: true, sandboxSessionId, state });

        const manifestReads = harness.internalOutputs.filter(({ command }) =>
          command.includes(posix.basename(manifestPath)),
        );
        expect(manifestReads.map(({ bytes }) => bytes)).toContain(1024 * 1024 + 1);
        expect(Math.max(...manifestReads.map(({ bytes }) => bytes))).toBe(1024 * 1024 + 1);
        expect(harness.reads).not.toContain(manifestPath);
        expect(Object.keys(JSON.parse(await readFile(manifestPath, "utf8")))).toEqual(["policy"]);
        expect(await readFile(policyFile!, "utf8")).toBe("Policy reference.\n");
        expect((await stat(policyFile!)).ino).not.toBe(installedBefore);
      });
    } finally {
      await harness.cleanup();
    }
  });

  it("reinstalls a session's skill on reopen after another session sharing the sandbox overwrote it", async () => {
    const harness = await hostSharedSandbox();
    try {
      await withBundledCompiledArtifacts(harness.artifacts, async () => {
        const sessionA = session([fooSkill("A")]);
        const sessionB = session([fooSkill("B")]);
        const sandboxSessionId = sessionA.get(SessionIdKey)!;
        const installed = async () => {
          const [reference] = await harness.files((path) =>
            path.endsWith("/skills/foo/references/foo.md"),
          );
          const [markdown] = await harness.files((path) => path.endsWith("/skills/foo/SKILL.md"));
          return [await readFile(markdown!, "utf8"), await readFile(reference!, "utf8")];
        };

        const state = await harness.turn({
          ctx: sessionA,
          owner: true,
          sandboxSessionId,
          state: null,
        });
        expect(await installed()).toEqual([
          expect.stringContaining("# Foo A"),
          "Foo reference A.\n",
        ]);

        await harness.turn({ ctx: sessionB, owner: false, sandboxSessionId, state });
        expect(await installed()).toEqual([
          expect.stringContaining("# Foo B"),
          "Foo reference B.\n",
        ]);

        await harness.turn({ ctx: sessionA, owner: true, sandboxSessionId, state });
        expect(await installed()).toEqual([
          expect.stringContaining("# Foo A"),
          "Foo reference A.\n",
        ]);
      });
    } finally {
      await harness.cleanup();
    }
  });
});

describe("dynamic skill manifests for a defineParentSandbox() subagent", () => {
  it("keys the parent's and the child's manifest by their own session ids, and the child's id is stable across its steps", async () => {
    const ids = { child: [] as string[], parent: [] as string[] };
    const listings: string[] = [];
    const list = (toolCallId: string) =>
      toolCallStreamResult({
        input: JSON.stringify({ command: "find / -name '.eve-dynamic-skills.*' 2>/dev/null" }),
        toolCallId,
        toolName: "bash",
      });
    const sessionIdNow = () => contextStorage.getStore()?.get(SessionIdKey) ?? "";
    const childModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          ids.child.push(sessionIdNow());
          const outputs = toolOutputsFrom(options);
          if (outputs.length > 0) listings.push(outputs.at(-1)!);
          if (outputs.length === 0) return list("call_child_ls_1");
          if (outputs.length === 1) return list("call_child_ls_2");
          return textStreamResult("CHILD_DONE");
        },
        modelId: "manifest-child",
        provider: "eve-test",
      }),
    );
    const parentModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          ids.parent.push(sessionIdNow());
          const users = JSON.stringify(options.prompt.filter((part) => part.role === "user"));
          const outputs = toolOutputsFrom(options);
          if (!users.includes("CHILD_DONE")) {
            if (outputs.length === 0) {
              return toolCallStreamResult({
                input: JSON.stringify({ message: "Review" }),
                toolCallId: "call_reviewer",
                toolName: "reviewer",
              });
            }
            return textStreamResult("Delegated.");
          }
          if (outputs.length === 1) return list("call_parent_ls");
          listings.push(outputs.at(-1)!);
          return textStreamResult("PARENT_DONE");
        },
        modelId: "manifest-parent",
        provider: "eve-test",
      }),
    );
    const notes = (owner: string) =>
      defineDynamic(() =>
        defineSkill({
          content: `# ${owner} notes`,
          description: `The ${owner} notes.`,
          files: { "references/notes.md": `${owner} reference.\n` },
        }),
      );
    const graph = await buildAgentGraph({
      root: {
        instructions: "Delegate reviews to reviewer.",
        model: parentModel,
        name: "lead",
        sandbox: JustBashSandbox.environment(),
        skills: { "lead-notes": notes("lead") },
        subagents: {
          reviewer: {
            kind: "local",
            spec: {
              description: "Reviews in the shared sandbox.",
              instructions: "List the shared sandbox.",
              model: childModel,
              sandbox: defineParentSandbox(),
            },
          },
        },
      },
    });

    const parent = await createSession(fromAgentGraph(graph));
    try {
      await (await parent.send("Review this change.")).result();
      await expect.poll(() => ids.parent.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(4);
      await expect.poll(() => listings.length, { timeout: 10_000 }).toBe(3);
    } finally {
      await parent.end().catch(() => {});
    }

    const parentId = new Set(ids.parent);
    const childId = new Set(ids.child);
    expect(parentId.size).toBe(1);
    expect(childId.size).toBe(1);
    expect(ids.child).toHaveLength(3);
    expect([...childId][0]).not.toBe([...parentId][0]);
    const manifestOf = (sessionId: string) =>
      `.eve-dynamic-skills.${createHash("sha256").update(sessionId).digest("hex")}.json`;
    const manifests = (listing: string) =>
      [...listing.matchAll(/\.eve-dynamic-skills\.[0-9a-f]{64}\.json/g)].map(([name]) => name);
    expect(listings.map(manifests)).toEqual([
      [manifestOf([...parentId][0]!)],
      [manifestOf([...parentId][0]!)],
      [manifestOf([...parentId][0]!)],
    ]);
  });
});
