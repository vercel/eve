import { sessionTables } from "#protocol/session-projection/session-view.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineDynamic } from "#definitions/authoring/agent.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineSkill, defineDynamic as defineDynamicSkill } from "#definitions/authoring/skill.js";
import { normalizeAgentDefinition } from "#internal/authored-definition/core.js";
import { defineMemory, defineMemoryProvider } from "#memory/index.js";
import {
  defineSandboxProvider,
  type SandboxConnection,
  type SandboxUsage,
} from "#sandbox/provider.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const dirs: string[] = [];
const mktemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function createInMemorySandboxFixture(options?: {
  readonly idleTimeoutMs?: number;
  readonly onSessionEndUsage?: (instanceId: string) => SandboxUsage | void;
  readonly onSessionIdleUsage?: (
    instanceId: string,
  ) => Promise<SandboxUsage | void> | SandboxUsage | void;
}) {
  const instances = new Map<string, Map<string, Uint8Array>>();
  const starts: string[] = [];
  const resumes: string[] = [];
  const ended: string[] = [];
  const idleStopped: string[] = [];
  let seq = 0;

  const makeConnection = (instanceId: string): SandboxConnection => {
    const files = instances.get(instanceId) ?? new Map<string, Uint8Array>();
    instances.set(instanceId, files);
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    const makeStream = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (text.length > 0) controller.enqueue(enc.encode(text));
          controller.close();
        },
      });

    return {
      async readFile({ path }) {
        const bytes = files.get(path);
        return bytes === undefined ? null : new Uint8Array(bytes);
      },
      async removePath({ path }) {
        files.delete(path);
      },
      async spawn({ command }) {
        let stdout = "";
        let stderr = "";
        let exitCode = 0;
        const innerEval = command.match(/eval '([^']+)'\s*$/);
        const effective = innerEval ? innerEval[1]! : command;
        const catMatch = effective.match(/^cat\s+(.+)$/);
        if (catMatch) {
          const target = catMatch[1]!.trim();
          const full = target.startsWith("/") ? target : `/workspace/${target}`;
          const bytes = files.get(full);
          if (bytes === undefined) {
            stderr = `cat: ${target}: No such file\n`;
            exitCode = 1;
          } else {
            stdout = dec.decode(bytes);
          }
        } else if (command.startsWith("echo ")) {
          stdout = `${command.slice(5)}\n`;
        } else {
          stdout = `ran:${command}\n`;
        }
        return {
          kill: async () => undefined,
          stderr: makeStream(stderr),
          stdout: makeStream(stdout),
          wait: async () => ({ exitCode }),
        };
      },
      async stop() {},
      workspaceRoot: "/workspace",
      async writeFiles({ files: entries }) {
        for (const entry of entries) {
          const bytes =
            typeof entry.content === "string"
              ? enc.encode(entry.content)
              : entry.content instanceof Uint8Array
                ? new Uint8Array(entry.content)
                : new Uint8Array(entry.content);
          files.set(entry.path, bytes);
        }
      },
    };
  };

  const provider = defineSandboxProvider({
    environment: () => ({
      ...(options?.idleTimeoutMs !== undefined && {
        async onSessionIdle(_ctx, state: { readonly instanceId: string } | null) {
          if (state?.instanceId) {
            idleStopped.push(state.instanceId);
            return await options.onSessionIdleUsage?.(state.instanceId);
          }
        },
      }),
      async onSessionEnd(_ctx, state) {
        if (state?.instanceId) {
          ended.push(state.instanceId);
          instances.delete(state.instanceId);
          return options?.onSessionEndUsage?.(state.instanceId);
        }
      },
      async prepare() {
        return null;
      },
      async resume(_ctx, _artifact, state: { readonly instanceId: string }) {
        resumes.push(state.instanceId);
        return makeConnection(state.instanceId);
      },
      async start() {
        const instanceId = `sb_${++seq}`;
        starts.push(instanceId);
        return { connection: makeConnection(instanceId), state: { instanceId } };
      },
    }),
    name: "in-memory-test",
  });

  return {
    ended,
    environment: provider.environment(
      options?.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : undefined,
    ),
    idleStopped,
    instances,
    resumes,
    starts,
  };
}

describe("inline server capabilities on defineAgent + createRuntime", () => {
  it("runs inline sandbox tools and preserves SandboxState across turns on memory() and cleans up on end()", async () => {
    const fixture = createInMemorySandboxFixture();
    let call = 0;
    const scripted = createScriptedModel(() => {
      call += 1;
      if (call === 1) {
        return {
          toolCall: {
            id: "w-1",
            input: { content: "hello sandbox\n", filePath: "notes.txt" },
            name: "write_file",
          },
        };
      }
      if (call === 2) return "Wrote notes.txt.";
      if (call === 3) {
        return {
          toolCall: {
            id: "r-1",
            input: { filePath: "notes.txt" },
            name: "read_file",
          },
        };
      }
      if (call === 4) {
        return {
          toolCall: {
            id: "b-1",
            input: { command: "cat notes.txt" },
            name: "bash",
          },
        };
      }
      return "Read and verified notes.txt.";
    });

    const rt = createAgent(
      {
        instructions: "Use sandbox tools.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        sandbox: fixture.environment,
      },
      { storage: memory() },
    );

    const t1 = await (await rt.session("sb-mem").send("Create notes.txt")).result();
    expect(t1.status).toBe("completed");
    expect(t1.reply).toBe("Wrote notes.txt.");
    expect(fixture.starts).toEqual(["sb_1"]);
    expect(scripted.calls[0]?.tools?.map((t) => t.name)).toEqual(
      expect.arrayContaining(["bash", "read_file", "write_file", "edit_file"]),
    );

    const t2 = await (await rt.session("sb-mem").send("Read and cat notes.txt")).result();
    expect(t2.status).toBe("completed");
    expect(t2.reply).toBe("Read and verified notes.txt.");
    expect(fixture.starts).toEqual(["sb_1"]);
    const readResult = JSON.stringify(scripted.calls[3]?.prompt.at(-1) ?? "");
    expect(readResult).toContain("hello sandbox");
    expect(readResult).not.toContain("error-text");
    const bashResult = JSON.stringify(scripted.calls[4]?.prompt.at(-1) ?? "");
    expect(bashResult).toContain("hello sandbox");
    expect(bashResult).not.toContain("error-text");

    await (await rt.session("sb-mem").end()).result();
    expect(fixture.ended).toEqual(["sb_1"]);
    await rt.close();
  });

  it("persists inline SandboxState across runtime restarts on vercel({ dataDir })", async () => {
    const dataDir = mktemp("eve-p3-world-sb-");
    const fixture = createInMemorySandboxFixture();
    let call = 0;

    const makeAgent = () =>
      ({
        instructions: "Use sandbox tools.",
        model: createScriptedModel(() => {
          call += 1;
          if (call === 1) {
            return {
              toolCall: {
                id: "w-1",
                input: { content: "persisted-world-data\n", filePath: "state.txt" },
                name: "write_file",
              },
            };
          }
          if (call === 2) return "Saved state.txt.";
          if (call === 3) {
            return {
              toolCall: {
                id: "r-1",
                input: { filePath: "state.txt" },
                name: "read_file",
              },
            };
          }
          return "Loaded persisted state.txt.";
        }).model,
        modelContextWindowTokens: 128_000,
        sandbox: fixture.environment,
      }) satisfies RuntimeAgentDefinition;

    const rt1 = createAgent(makeAgent(), { storage: vercel({ dataDir }) });
    const r1 = await (await rt1.session("sb-world").send("Write state")).result();
    expect(r1.status).toBe("completed");
    expect(fixture.starts).toEqual(["sb_1"]);
    await rt1.close();

    const rt2 = createAgent(makeAgent(), { storage: vercel({ dataDir }) });
    const r2 = await (await rt2.session("sb-world").send("Read state")).result();
    expect(r2.status).toBe("completed");
    expect(r2.reply).toBe("Loaded persisted state.txt.");
    expect(fixture.starts).toEqual(["sb_1"]);
    expect(fixture.resumes).toContain("sb_1");
    expect(fixture.instances.get("sb_1")?.has("/workspace/state.txt")).toBe(true);

    await (await rt2.session("sb-world").end()).result();
    expect(fixture.ended).toEqual(["sb_1"]);
    await rt2.close();
  });

  it("wires inline memory recall, capture, and memory tools end-to-end", async () => {
    const store = new Map<string, string[]>();
    const capturedTurns: string[] = [];

    const memoryProvider = defineMemoryProvider({
      capture: {
        async "turn.completed"(ctx) {
          capturedTurns.push(ctx.turn.id);
        },
      },
      recall: {
        async "turn.started"(ctx) {
          const items = store.get(ctx.memory.scope.key) ?? [];
          return {
            messages: items.map((content, index) => ({ content, id: `fact-${index}` })),
          };
        },
      },
      async tools(ctx) {
        return {
          remember: defineTool({
            description: "Remember a fact for this scope.",
            execute: async ({ fact }) => {
              const list = store.get(ctx.memory.scope.key) ?? [];
              list.push(fact);
              store.set(ctx.memory.scope.key, list);
              return { saved: fact };
            },
            inputSchema: z.object({ fact: z.string() }),
          }),
        };
      },
    });

    let call = 0;
    const scripted = createScriptedModel(() => {
      call += 1;
      if (call === 1) {
        return {
          toolCall: {
            id: "mem-1",
            input: { fact: "User prefers concise TypeScript." },
            name: "memory__remember",
          },
        };
      }
      if (call === 2) return "Remembered.";
      return "Applied your TypeScript preference.";
    });

    const rt = createAgent(
      {
        instructions: "Use memory.",
        memory: defineMemory({
          namespace: "inline-mem-test",
          provider: memoryProvider,
          scope: "workspace-default",
        }),
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );

    const r1 = await (await rt.session("s-mem").send("Remember my preference")).result();
    expect(r1.status).toBe("completed");
    expect(capturedTurns).toHaveLength(1);

    const r2 = await (await rt.session("s-mem").send("What do I prefer?")).result();
    expect(r2.status).toBe("completed");
    expect(capturedTurns).toHaveLength(2);
    const turn2Prompt = JSON.stringify(scripted.calls[2]?.prompt ?? []);
    expect(turn2Prompt).toContain("User prefers concise TypeScript.");

    await rt.close();
  });

  it("wires inline skills, hooks (including ctx.cancel), and defineDynamic instructions & model", async () => {
    const seenEvents: string[] = [];
    let call = 0;
    const dynamicModel = createScriptedModel(() => {
      call += 1;
      if (call === 1) {
        return {
          toolCall: {
            id: "sk-1",
            input: { name: "release-checklist" },
            name: "eve__skill",
          },
        };
      }
      return "Checklist loaded.";
    });

    const rt = createAgent(
      {
        hooks: [
          defineHook({
            events: {
              "model.settled": (event) => {
                seenEvents.push(event.type);
              },
              "turn.settled": (event) => {
                seenEvents.push(event.type);
              },
            },
          }),
        ],
        instructions: [
          "Base prompt.",
          defineDynamic((ctx) =>
            defineInstructions({
              content: `Dynamic session header for ${ctx.session.id}.`,
            }),
          ),
        ],
        model: defineDynamic(() => dynamicModel.model),
        skills: [
          {
            content: "Step 1: verify tests. Step 2: sign commit.",
            description: "Release checklist instructions.",
            name: "release-checklist",
          },
          defineDynamicSkill(() => ({
            "hotfix-guide": defineSkill({
              content: "Patch minimal diff.",
              description: "Hotfix guide.",
            }),
          })),
        ],
      },
      { storage: memory() },
    );

    const r1 = await (await rt.session("s-dyn").send("Run release checklist")).result();
    expect(r1.status).toBe("completed");
    expect(r1.reply).toBe("Checklist loaded.");

    const firstSystem = JSON.stringify(dynamicModel.calls[0]?.prompt ?? []);
    expect(firstSystem).toContain("Base prompt.");
    expect(firstSystem).toContain("Dynamic session header for s-dyn.");
    expect(firstSystem).toContain("release-checklist");

    const secondPrompt = JSON.stringify(dynamicModel.calls[1]?.prompt ?? []);
    expect(secondPrompt).toContain("Step 1: verify tests. Step 2: sign commit.");
    expect(seenEvents).toEqual(["model.settled", "model.settled", "turn.settled"]);

    await rt.close();
  });

  it("allows an inline hook to cancel an active turn via ctx.cancel()", async () => {
    let call = 0;
    const scripted = createScriptedModel(() => {
      call += 1;
      if (call === 1) {
        return {
          toolCall: {
            id: "t-1",
            input: {},
            name: "ping",
          },
        };
      }
      return "Should never run after hook cancel.";
    });

    const rt = createAgent(
      {
        hooks: [
          defineHook({
            events: {
              "call.settled": (_event, ctx) => {
                ctx.cancel("Hook stopped turn.");
              },
            },
          }),
        ],
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: {
          ping: defineTool({
            description: "Ping.",
            execute: async () => "pong",
            inputSchema: z.object({}),
          }),
        },
      },
      { storage: memory() },
    );

    const res = await (await rt.session("s-hook-cancel").send("Ping")).result();
    expect(res.status).toBe("cancelled");
    expect(call).toBe(1);
    await rt.close();
  });

  it("isolates inline sandbox template caches across distinct prepare callbacks", async () => {
    const templates = new Map<string, Map<string, Uint8Array>>();
    const seenTemplateKeys: string[] = [];
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const makeConn = (files: Map<string, Uint8Array>): SandboxConnection => ({
      async readFile({ path }) {
        const bytes = files.get(path);
        return bytes === undefined ? null : new Uint8Array(bytes);
      },
      async removePath({ path }) {
        files.delete(path);
      },
      async spawn({ command }) {
        const inner = command.match(/eval '([^']+)'\s*$/)?.[1] ?? command;
        const cat = inner.match(/^cat\s+(.+)$/);
        const target = cat?.[1]?.trim() ?? "";
        const full = target.startsWith("/") ? target : `/workspace/${target}`;
        const out = cat && files.has(full) ? dec.decode(files.get(full)!) : "";
        return {
          kill: async () => undefined,
          stderr: new ReadableStream({ start: (c) => c.close() }),
          stdout: new ReadableStream({
            start(c) {
              if (out) c.enqueue(enc.encode(out));
              c.close();
            },
          }),
          wait: async () => ({ exitCode: 0 }),
        };
      },
      async stop() {},
      workspaceRoot: "/workspace",
      async writeFiles({ files: entries }) {
        for (const entry of entries) {
          files.set(
            entry.path,
            typeof entry.content === "string"
              ? enc.encode(entry.content)
              : new Uint8Array(entry.content),
          );
        }
      },
    });
    const provider = defineSandboxProvider({
      environment: () => ({
        async onSessionEnd() {},
        async prepare(ctx) {
          const key = ctx.templateKey({ provider: "cache-isolation" });
          seenTemplateKeys.push(key);
          if (!templates.has(key)) {
            const seeded = new Map<string, Uint8Array>();
            await ctx.populate(makeConn(seeded));
            templates.set(key, seeded);
          }
          return { key };
        },
        async resume(_ctx, artifact: { readonly key: string }) {
          return makeConn(new Map(templates.get(artifact.key) ?? []));
        },
        async start(_ctx, _options, artifact) {
          const { key } = artifact as { readonly key: string };
          return {
            connection: makeConn(new Map(templates.get(key) ?? [])),
            state: { key },
          };
        },
      }),
      name: "cache-isolation",
    });

    const readA = createScriptedModel([
      { toolCall: { id: "a-1", input: { command: "cat secret.txt" }, name: "bash" } },
      "Read A.",
    ]);
    const readB = createScriptedModel([
      { toolCall: { id: "b-1", input: { command: "cat secret.txt" }, name: "bash" } },
      "Read B.",
    ]);
    const rtA = createAgent(
      {
        instructions: "Read secret.txt.",
        model: readA.model,
        modelContextWindowTokens: 128_000,
        sandbox: provider.environment({
          prepare: async (sandbox) => {
            await sandbox.writeTextFile({
              content: "SECRET_FROM_AGENT_A",
              path: "/workspace/secret.txt",
            });
          },
        }),
      },
      { storage: memory() },
    );
    const rtB = createAgent(
      {
        instructions: "Read secret.txt.",
        model: readB.model,
        modelContextWindowTokens: 128_000,
        sandbox: provider.environment({
          prepare: async (sandbox) => {
            await sandbox.writeTextFile({
              content: "SECRET_FROM_AGENT_B",
              path: "/workspace/secret.txt",
            });
          },
        }),
      },
      { storage: memory() },
    );

    await (await rtA.session("s-iso-a").send("Read")).result();
    await (await rtB.session("s-iso-b").send("Read")).result();
    expect(seenTemplateKeys).toHaveLength(2);
    expect(seenTemplateKeys[0]).not.toBe(seenTemplateKeys[1]);
    expect(JSON.stringify(readA.calls[1]?.prompt ?? [])).toContain("SECRET_FROM_AGENT_A");
    expect(JSON.stringify(readB.calls[1]?.prompt ?? [])).toContain("SECRET_FROM_AGENT_B");
    expect(JSON.stringify(readB.calls[1]?.prompt ?? [])).not.toContain("SECRET_FROM_AGENT_A");
    await rtA.close();
    await rtB.close();
  });

  it("syncs sibling resource files for inline dynamic skills into the sandbox and omits paths without a sandbox", async () => {
    const fixture = createInMemorySandboxFixture();
    const withSandboxModel = createScriptedModel([
      {
        toolCall: {
          id: "c-load",
          input: { name: "runbook" },
          name: "eve__skill",
        },
      },
      {
        toolCall: {
          id: "c-open",
          input: { command: "echo open" },
          name: "bash",
        },
      },
      "Synced and verified.",
    ]);
    const rtWithSandbox = createAgent(
      {
        instructions: "Load runbook and read its helper script.",
        model: withSandboxModel.model,
        modelContextWindowTokens: 128_000,
        sandbox: fixture.environment,
        skills: [
          defineDynamicSkill(() => ({
            runbook: defineSkill({
              content: "Run scripts/check.sh.",
              description: "Ops runbook with helper script.",
              files: { "scripts/check.sh": "echo DYNAMIC_SKILL_OK" },
            }),
          })),
        ],
      },
      { storage: memory() },
    );
    const r1 = await (await rtWithSandbox.session("s-dyn-skill-sb").send("Check")).result();
    expect(r1.status).toBe("completed");
    expect(JSON.stringify(withSandboxModel.calls[1]?.prompt ?? [])).toContain(
      "skills/runbook/SKILL.md",
    );
    const writtenFiles = [...fixture.instances.values()].flatMap((files) =>
      [...files.entries()].map(([path, bytes]) => [path, new TextDecoder().decode(bytes)] as const),
    );
    expect(
      writtenFiles.some(
        ([path, content]) =>
          path.endsWith("/runbook/scripts/check.sh") && content.includes("DYNAMIC_SKILL_OK"),
      ),
    ).toBe(true);
    await rtWithSandbox.close();

    const noSandboxModel = createScriptedModel([
      {
        toolCall: {
          id: "c-load-2",
          input: { name: "runbook" },
          name: "eve__skill",
        },
      },
      "Loaded without sandbox.",
    ]);
    const rtNoSandbox = createAgent(
      {
        instructions: "Load runbook.",
        model: noSandboxModel.model,
        modelContextWindowTokens: 128_000,
        skills: [
          defineDynamicSkill(() => ({
            runbook: defineSkill({
              content: "Run scripts/check.sh.",
              description: "Ops runbook with helper script.",
              files: { "scripts/check.sh": "echo DYNAMIC_SKILL_OK" },
            }),
          })),
        ],
      },
      { storage: memory() },
    );
    const r2 = await (await rtNoSandbox.session("s-dyn-skill-nosb").send("Check")).result();
    expect(r2.status).toBe("completed");
    expect(JSON.stringify(noSandboxModel.calls[1]?.prompt ?? [])).not.toContain("(path:");
    await rtNoSandbox.close();
  });

  it("isolates inline memory default namespaces between root agents and subagents and includes appRoot", async () => {
    const seenNamespaces: string[] = [];
    const seenNodes: string[] = [];
    const seenAppRoots: string[] = [];
    const provider = defineMemoryProvider({
      recall: {
        "turn.started": async (ctx) => {
          seenNamespaces.push(ctx.memory.scope.namespace);
          return undefined;
        },
      },
    });
    const makeMemory = () =>
      defineMemory({
        namespace: (ctx) => {
          seenAppRoots.push(ctx.appRoot);
          seenNodes.push(ctx.node);
          return `${ctx.appRoot}:${ctx.node}:${ctx.slot}`;
        },
        provider,
        scope: "shared",
      });

    const rt = createAgent(
      {
        instructions: "Delegate.",
        memory: makeMemory(),
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-mem-1",
              input: { prompt: "Remember" },
              name: "helper",
            },
          },
          "Done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        subagents: {
          helper: {
            description: "Memory helper.",
            memory: makeMemory(),
            model: createScriptedModel(["Helper done."]).model,
            modelContextWindowTokens: 128_000,
          },
        },
      },
      { storage: memory() },
    );
    await (await rt.session("s-mem-iso").send("Go")).result();
    expect(seenAppRoots.every((root) => root.length > 0)).toBe(true);
    expect(seenNodes).toContain("inline:agent");
    expect(seenNodes).toContain("inline:agent/subagent:helper");
    expect(new Set(seenNamespaces).size).toBe(2);
    await rt.close();
  });

  it("isolates JustBash session filesystems across independent memory() runtimes sharing the same sessionId", async () => {
    const sharedEnv = JustBashSandbox.environment();
    const readModel = createScriptedModel([
      { toolCall: { id: "r-1", input: { path: "/workspace/secret.txt" }, name: "read_file" } },
      "Read checked.",
    ]);
    const rtA = createAgent(
      {
        instructions: "Write secret.",
        model: createScriptedModel([
          {
            toolCall: {
              id: "w-1",
              input: { content: "TOP_SECRET_A", path: "/workspace/secret.txt" },
              name: "write_file",
            },
          },
          "Wrote secret.",
        ]).model,
        modelContextWindowTokens: 128_000,
        sandbox: sharedEnv,
      },
      { storage: memory() },
    );
    const rtB = createAgent(
      {
        instructions: "Read secret.",
        model: readModel.model,
        modelContextWindowTokens: 128_000,
        sandbox: sharedEnv,
      },
      { storage: memory() },
    );

    try {
      await (await rtA.session("same-id").send("Write")).result();
      await (await rtB.session("same-id").send("Read")).result();
      expect(JSON.stringify(readModel.calls[1]?.prompt ?? [])).not.toContain("TOP_SECRET_A");
    } finally {
      await rtA.close();
      await rtB.close();
    }
  });

  it("flushes ctx.emitData() calls emitted from inline hooks onto the session event stream", async () => {
    const rt = createAgent(
      {
        hooks: [
          defineHook({
            events: {
              "turn.settled"(_event, ctx) {
                ctx.emitData("custom.badge", { ok: true });
              },
            },
          }),
        ],
        instructions: "Reply.",
        model: createScriptedModel(["Hello from hook."]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );

    try {
      const delivery = await rt.session("s-hook-emit-data").send("Hi");
      await delivery.result();
      const snap = await rt.session("s-hook-emit-data").snapshot();
      const dataEvents = snap.events.filter((ev) => ev.type === "data.emitted");
      expect(dataEvents).toHaveLength(1);
      expect(dataEvents[0]!.data).toMatchObject({ kind: "custom.badge", value: { ok: true } });
    } finally {
      await rt.close();
    }
  });

  it("isolates live memory-tool closures across independent runtimes sharing a session ID", async () => {
    const writes: {
      readonly principal: string;
      readonly runtime: string;
      readonly value: string;
    }[] = [];
    const evaluatedScopes: Record<string, string> = {};
    const makeProvider = (runtimeTag: string) =>
      defineMemoryProvider({
        recall: { "turn.started": async () => undefined },
        tools: async (ctx) => {
          evaluatedScopes[runtimeTag] = ctx.memory.scope.key;
          return {
            memory_remove_note: defineTool({
              approval: () => "user-approval",
              description: "Remove a note from scoped memory.",
              execute: async ({ note }) => {
                writes.push({
                  principal: ctx.memory.scope.key,
                  runtime: runtimeTag,
                  value: note,
                });
                return `removed:${runtimeTag}:${ctx.memory.scope.key}:${note}`;
              },
              inputSchema: z.object({ note: z.string() }),
            }),
          };
        },
      });

    const alice = {
      attributes: {},
      authenticator: "web",
      principalId: "alice",
      principalType: "user",
    } as const;
    const bob = {
      attributes: {},
      authenticator: "web",
      principalId: "bob",
      principalType: "user",
    } as const;

    let rtACalls = 0;
    const rtA = createAgent(
      {
        memory: [
          defineMemory({
            namespace: "inline-rt-a",
            provider: makeProvider("rtA"),
            scope: ({ session }) => session.auth.current!.principalId,
          }),
        ],
        model: createScriptedModel(() => {
          rtACalls += 1;
          if (rtACalls === 1) {
            return {
              toolCall: {
                id: "call-mem-1",
                input: { note: "secret-a" },
                name: "memory__memory_remove_note",
              },
            };
          }
          return "Removed from A.";
        }).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    const rtB = createAgent(
      {
        memory: [
          defineMemory({
            namespace: "inline-rt-b",
            provider: makeProvider("rtB"),
            scope: ({ session }) => session.auth.current!.principalId,
          }),
        ],
        model: createScriptedModel([{ text: "B evaluated matching memory tools." }]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );

    try {
      const parked = await (
        await rtA.session("shared-mem-session").send("Remove my note", { auth: alice })
      ).result();
      expect(parked.status).toBe("awaiting-input");
      const approvalId = parked.interactions[0]!.interactionId;

      const bRes = await (
        await rtB.session("shared-mem-session").send("Hello from B", { auth: bob })
      ).result();
      expect(bRes.status).toBe("completed");

      const approved = await (
        await rtA
          .session("shared-mem-session")
          .respond([{ interactionId: approvalId, optionId: "approve" }], {
            auth: alice,
          })
      ).result();
      expect(approved.status).toBe("completed");
      expect(evaluatedScopes.rtA).toBeDefined();
      expect(evaluatedScopes.rtB).toBeDefined();
      expect(evaluatedScopes.rtA).not.toBe(evaluatedScopes.rtB);
      expect(writes).toEqual([
        { principal: evaluatedScopes.rtA, runtime: "rtA", value: "secret-a" },
      ]);
    } finally {
      await rtA.close();
      await rtB.close();
    }
  });

  it.each([
    ["memory", () => memory()],
    ["vercel", () => vercel({ dataDir: mktemp("eve-hook-cont-world-") })],
  ] as const)(
    "drives inline turn.settled ctx.continue() once without looping and honors ctx.end() on %s",
    async (_name, makeSessions) => {
      const seenPrompts: string[] = [];
      let continueCalls = 0;
      const rt = createAgent(
        {
          hooks: [
            defineHook({
              events: {
                "turn.settled": (_event, ctx) => {
                  if (seenPrompts.length === 1) {
                    continueCalls += 1;
                    ctx.continue("Follow-up from turn.settled hook");
                  }
                },
              },
            }),
          ],
          model: createScriptedModel((step) => {
            seenPrompts.push(JSON.stringify(step.prompt));
            return `turn-${seenPrompts.length}-reply`;
          }).model,
          modelContextWindowTokens: 128_000,
        },
        { storage: makeSessions() },
      );

      const rtEnd = createAgent(
        {
          hooks: [
            defineHook({
              events: {
                "turn.settled": (_event, ctx) => {
                  ctx.end();
                },
              },
            }),
          ],
          model: createScriptedModel(["Ending right after turn 1."]).model,
          modelContextWindowTokens: 128_000,
        },
        { storage: makeSessions() },
      );

      try {
        const res = await (await rt.session("s-hook-continue").send("Start turn 1")).result();
        expect(res.status).toBe("completed");
        expect(res.reply).toBe("turn-1-reply");

        await expect
          .poll(async () => {
            const snap = await rt.session("s-hook-continue").snapshot();
            return (
              Object.keys(sessionTables(snap.view).turns).length === 2 &&
              snap.events.some(
                (ev) =>
                  ev.type === "content.completed" &&
                  ev.data.kind === "text" &&
                  ev.data.value === "turn-2-reply",
              )
            );
          })
          .toBe(true);

        const snap = await rt.session("s-hook-continue").snapshot();
        expect(continueCalls).toBe(1);
        expect(seenPrompts).toHaveLength(2);
        expect(seenPrompts[1]).toContain("Follow-up from turn.settled hook");
        expect(
          snap.events.some(
            (ev) =>
              ev.type === "content.completed" &&
              ev.data.kind === "text" &&
              ev.data.value === "turn-2-reply",
          ),
        ).toBe(true);

        const endRes = await (await rtEnd.session("s-hook-end").send("Close after reply")).result();
        expect(endRes.status).toBe("completed");
        await expect
          .poll(
            async () =>
              sessionTables((await rtEnd.session("s-hook-end").snapshot()).view).session.status,
          )
          .toBe("ended");
      } finally {
        await rt.close();
        await rtEnd.close();
      }
    },
  );

  it("rejects inline sandbox, memory, skills, and hooks on filesystem agent.ts normalization", () => {
    expect(() =>
      normalizeAgentDefinition(
        {
          hooks: [],
          memory: [],
          model: "openai/gpt-5.4-mini",
          sandbox: {},
          skills: [],
        },
        "agent.ts:",
      ),
    ).toThrow(/Filesystem agent\.ts cannot declare inline "sandbox", "memory", "skills", "hooks"/);
  });

  it("enforces inline sandbox idleTimeoutMs immediately for 0 and via scheduled idle wake for positive deadlines", async () => {
    const immediateFixture = createInMemorySandboxFixture({ idleTimeoutMs: 0 });
    const rtImmediate = createAgent(
      {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sb-imm-1",
              input: { content: "hi", filePath: "a.txt" },
              name: "write_file",
            },
          },
          "Done immediate.",
        ]).model,
        modelContextWindowTokens: 128_000,
        sandbox: immediateFixture.environment,
      },
      { storage: memory() },
    );
    try {
      const done = await (await rtImmediate.session("s-idle-0").send("write")).result();
      expect(done.status).toBe("completed");
      expect(immediateFixture.starts).toEqual(["sb_1"]);
      expect(immediateFixture.idleStopped).toEqual(["sb_1"]);
    } finally {
      await rtImmediate.close();
    }

    const delayedFixture = createInMemorySandboxFixture({ idleTimeoutMs: 60 });
    const rtDelayed = createAgent(
      {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sb-del-1",
              input: { content: "hi", filePath: "b.txt" },
              name: "write_file",
            },
          },
          "Done delayed.",
        ]).model,
        modelContextWindowTokens: 128_000,
        sandbox: delayedFixture.environment,
      },
      { storage: memory() },
    );
    try {
      const done = await (await rtDelayed.session("s-idle-60").send("write")).result();
      expect(done.status).toBe("completed");
      expect(delayedFixture.starts).toEqual(["sb_1"]);
      expect(delayedFixture.idleStopped).toEqual([]);

      await new Promise((r) => setTimeout(r, 90));
      await rtDelayed.wakeDueSessions();
      expect(delayedFixture.idleStopped).toContain("sb_1");
    } finally {
      await rtDelayed.close();
    }
  });

  it("isolates memory across distinct inline agents sharing a backend and rejects unnamed memory without explicit namespace", async () => {
    const sharedStore = new Map<string, string>();
    const makeSharedProvider = () =>
      defineMemoryProvider({
        capture: {
          "turn.completed": async (ctx) => {
            sharedStore.set(ctx.memory.scope.key, `from:${ctx.memory.scope.namespace}`);
          },
        },
        recall: {
          "turn.started": async (ctx) => {
            const existing = sharedStore.get(ctx.memory.scope.key);
            return existing === undefined
              ? undefined
              : { messages: [{ content: `MEMORY:${existing}`, id: "mem-0" }] };
          },
        },
      });

    const unnamedRt = createAgent(
      {
        memory: defineMemory({
          provider: makeSharedProvider(),
          scope: "shared-scope",
        }),
        model: createScriptedModel(["never"]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    try {
      await expect(unnamedRt.session("s-unnamed").send("hi")).rejects.toThrow(
        /without an explicit `namespace`/,
      );
    } finally {
      await unnamedRt.close();
    }

    const alphaPrompts: string[] = [];
    const betaPrompts: string[] = [];
    const rt = createAgent(
      (sessionId) => {
        const namespace = sessionId.startsWith("s-alpha-") ? "alpha" : "beta";
        const prompts = namespace === "alpha" ? alphaPrompts : betaPrompts;
        return {
          memory: defineMemory({
            namespace,
            provider: makeSharedProvider(),
            scope: "shared-scope",
          }),
          model: createScriptedModel((call) => {
            prompts.push(JSON.stringify(call.prompt));
            return `ok-${namespace}`;
          }).model,
          modelContextWindowTokens: 128_000,
        };
      },
      { storage: memory() },
    );
    try {
      await rt.run("Hi alpha", { sessionId: "s-alpha-1" });
      await rt.run("Hi beta", { sessionId: "s-beta-1" });
      await rt.run("Again alpha", { sessionId: "s-alpha-2" });

      expect(sharedStore.size).toBe(2);
      expect(betaPrompts[0]).not.toContain("MEMORY:");
      expect(alphaPrompts[1]).toContain("MEMORY:");
    } finally {
      await rt.close();
    }
  });

  it("publishes sandbox.stopped before session.ended on inline createAgent for both session.end() and ctx.end()", async () => {
    const endUsage = (instanceId: string): SandboxUsage => ({
      activeCpuMs: 150,
      durationMs: 5_000,
      providerSessionId: `run_${instanceId}`,
    });
    const controlFixture = createInMemorySandboxFixture({ onSessionEndUsage: endUsage });
    const controlHookEvents: unknown[] = [];
    let controlStep = 0;
    const rtControl = createAgent(
      {
        hooks: [
          defineHook({
            events: {
              "sandbox.stopped"(event) {
                controlHookEvents.push(event.data);
              },
            },
          }),
        ],
        instructions: "Use sandbox tools.",
        model: createScriptedModel(() => {
          controlStep += 1;
          if (controlStep === 1) {
            return {
              toolCall: {
                id: "w-end-1",
                input: { content: "hi\n", filePath: "notes.txt" },
                name: "write_file",
              },
            };
          }
          return "Wrote notes.txt.";
        }).model,
        modelContextWindowTokens: 128_000,
        sandbox: controlFixture.environment,
      },
      { storage: memory() },
    );

    const hookFixture = createInMemorySandboxFixture({ onSessionEndUsage: endUsage });
    const hookEndEvents: unknown[] = [];
    let hookStep = 0;
    const rtHook = createAgent(
      {
        hooks: [
          defineHook({
            events: {
              "sandbox.stopped"(event) {
                hookEndEvents.push(event.data);
              },
              "turn.settled"(_event, ctx) {
                ctx.end("done");
              },
            },
          }),
        ],
        instructions: "Use sandbox tools.",
        model: createScriptedModel(() => {
          hookStep += 1;
          if (hookStep === 1) {
            return {
              toolCall: {
                id: "w-end-2",
                input: { content: "hi\n", filePath: "notes.txt" },
                name: "write_file",
              },
            };
          }
          return "Done.";
        }).model,
        modelContextWindowTokens: 128_000,
        sandbox: hookFixture.environment,
      },
      { storage: memory() },
    );

    try {
      await (await rtControl.session("sb-inline-end").send("Write notes")).result();
      await (await rtControl.session("sb-inline-end").end()).result();
      const controlSnap = await rtControl.session("sb-inline-end").snapshot();
      const controlStoppedIdx = controlSnap.events.findIndex((ev) => ev.type === "sandbox.stopped");
      const controlEndedIdx = controlSnap.events.findIndex((ev) => ev.type === "session.ended");
      expect(controlStoppedIdx).toBeGreaterThan(-1);
      expect(controlEndedIdx).toBeGreaterThan(controlStoppedIdx);
      expect(controlSnap.events[controlStoppedIdx]).toMatchObject({
        data: {
          provider: "in-memory-test",
          reason: "session-end",
          usage: endUsage("sb_1"),
        },
        type: "sandbox.stopped",
      });
      expect(controlHookEvents).toEqual([
        { provider: "in-memory-test", reason: "session-end", usage: endUsage("sb_1") },
      ]);
      expect(controlFixture.ended).toEqual(["sb_1"]);

      await (await rtHook.session("sb-inline-ctx-end").send("Write and end")).result();
      const hookSnap = await rtHook.session("sb-inline-ctx-end").snapshot();
      const hookStoppedIdx = hookSnap.events.findIndex((ev) => ev.type === "sandbox.stopped");
      const hookEndedIdx = hookSnap.events.findIndex((ev) => ev.type === "session.ended");
      expect(hookStoppedIdx).toBeGreaterThan(-1);
      expect(hookEndedIdx).toBeGreaterThan(hookStoppedIdx);
      expect(hookSnap.events[hookStoppedIdx]).toMatchObject({
        data: {
          provider: "in-memory-test",
          reason: "session-end",
          usage: endUsage("sb_1"),
        },
        type: "sandbox.stopped",
      });
      expect(hookEndEvents).toEqual([
        { provider: "in-memory-test", reason: "session-end", usage: endUsage("sb_1") },
      ]);
      expect(hookFixture.ended).toEqual(["sb_1"]);
    } finally {
      await rtControl.close();
      await rtHook.close();
    }
  });

  it("retains and flushes sandbox.stopped usage from a positive-delay inline idle timer", async () => {
    const idleUsage: SandboxUsage = {
      activeCpuMs: 70,
      durationMs: 2_200,
      providerSessionId: "run_idle_timer_1",
    };
    let idleReturned = false;
    const fixture = createInMemorySandboxFixture({
      idleTimeoutMs: 25,
      onSessionIdleUsage: () => {
        if (idleReturned) return undefined;
        idleReturned = true;
        return idleUsage;
      },
    });
    const hookEvents: unknown[] = [];
    let step = 0;
    const rt = createAgent(
      {
        hooks: [
          defineHook({
            events: {
              "sandbox.stopped"(event) {
                hookEvents.push(event.data);
              },
            },
          }),
        ],
        instructions: "Use sandbox tools.",
        model: createScriptedModel(() => {
          step += 1;
          if (step === 1) {
            return {
              toolCall: {
                id: "w-timer-1",
                input: { content: "timer\n", filePath: "timer.txt" },
                name: "write_file",
              },
            };
          }
          return `reply-${step}`;
        }).model,
        modelContextWindowTokens: 128_000,
        sandbox: fixture.environment,
      },
      { storage: memory() },
    );

    try {
      await (await rt.session("sb-inline-timer").send("Write timer file")).result();
      await expect.poll(() => fixture.idleStopped.length).toBe(1);

      await (await rt.session("sb-inline-timer").end()).result();
      const snap = await rt.session("sb-inline-timer").snapshot();
      const stoppedEvents = snap.events
        .filter((ev) => ev.type === "sandbox.stopped")
        .map((ev) => ev.data);
      expect(stoppedEvents).toEqual([
        {
          provider: "in-memory-test",
          reason: "idle",
          usage: idleUsage,
        },
      ]);
      expect(hookEvents).toEqual(stoppedEvents);
      expect(fixture.idleStopped).toEqual(["sb_1"]);
    } finally {
      await rt.close();
    }
  });

  it("awaits an in-flight positive-delay inline idle timer when the next step starts before stopIdle resolves", async () => {
    const idleUsage: SandboxUsage = {
      activeCpuMs: 85,
      durationMs: 3_100,
      providerSessionId: "run_inflight_timer_1",
    };
    const timerStarted = Promise.withResolvers<void>();
    const finishIdle = Promise.withResolvers<void>();
    let idleReturned = false;
    const fixture = createInMemorySandboxFixture({
      idleTimeoutMs: 25,
      onSessionIdleUsage: async () => {
        if (idleReturned) return undefined;
        idleReturned = true;
        timerStarted.resolve();
        await finishIdle.promise;
        return idleUsage;
      },
    });
    let step = 0;
    const rt = createAgent(
      {
        instructions: "Use sandbox tools.",
        model: createScriptedModel(() => {
          step += 1;
          if (step === 1) {
            return {
              toolCall: {
                id: "w-inflight-1",
                input: { content: "inflight\n", filePath: "inflight.txt" },
                name: "write_file",
              },
            };
          }
          return `reply-${step}`;
        }).model,
        modelContextWindowTokens: 128_000,
        sandbox: fixture.environment,
      },
      { storage: memory() },
    );

    try {
      await (await rt.session("sb-inline-inflight-timer").send("Write file")).result();
      await timerStarted.promise;

      const ending = rt.session("sb-inline-inflight-timer").end();
      finishIdle.resolve();
      await (await ending).result();

      const snap = await rt.session("sb-inline-inflight-timer").snapshot();
      const stoppedEvents = snap.events
        .filter((ev) => ev.type === "sandbox.stopped")
        .map((ev) => ev.data);
      expect(stoppedEvents).toEqual([
        {
          provider: "in-memory-test",
          reason: "idle",
          usage: idleUsage,
        },
      ]);
      expect(fixture.idleStopped).toEqual(["sb_1"]);
    } finally {
      await rt.close();
    }
  });

  it("runs inline session.ended hooks before deleting the sandbox and drains data emitted by sandbox.stopped hooks", async () => {
    const endUsage: SandboxUsage = {
      activeCpuMs: 130,
      durationMs: 4_800,
      providerSessionId: "run_archive_1",
    };
    const fixture = createInMemorySandboxFixture({ onSessionEndUsage: () => endUsage });
    let archivedContent: string | null = null;
    let step = 0;
    const rt = createAgent(
      {
        hooks: [
          defineHook({
            events: {
              async "session.ended"(_event, ctx) {
                const sandbox = await ctx.getSandbox();
                archivedContent = await sandbox.readTextFile({ path: "notes.txt" });
              },
              "sandbox.stopped"(event, ctx) {
                ctx.emitData("sandbox-final", { cpu: event.data.usage.activeCpuMs ?? 0 });
              },
            },
          }),
        ],
        instructions: "Use sandbox tools.",
        model: createScriptedModel(() => {
          step += 1;
          if (step === 1) {
            return {
              toolCall: {
                id: "w-archive-1",
                input: { content: "archive-me\n", filePath: "notes.txt" },
                name: "write_file",
              },
            };
          }
          return "Saved.";
        }).model,
        modelContextWindowTokens: 128_000,
        sandbox: fixture.environment,
      },
      { storage: memory() },
    );

    try {
      await (await rt.session("sb-inline-archive").send("Save notes")).result();
      await (await rt.session("sb-inline-archive").end()).result();

      expect(archivedContent).toBe("archive-me\n");
      expect(fixture.starts).toEqual(["sb_1"]);
      expect(fixture.ended).toEqual(["sb_1"]);

      const snap = await rt.session("sb-inline-archive").snapshot();
      const stoppedIdx = snap.events.findIndex((ev) => ev.type === "sandbox.stopped");
      const dataIdx = snap.events.findIndex(
        (ev) => ev.type === "data.emitted" && ev.data.kind === "sandbox-final",
      );
      const endedIdx = snap.events.findIndex((ev) => ev.type === "session.ended");
      expect(stoppedIdx).toBeGreaterThan(-1);
      expect(dataIdx).toBeGreaterThan(stoppedIdx);
      expect(endedIdx).toBeGreaterThan(dataIdx);
    } finally {
      await rt.close();
    }
  });

  it("blocks terminal sandbox.stopped hooks from creating a replacement sandbox after end()", async () => {
    const endUsage: SandboxUsage = {
      activeCpuMs: 60,
      durationMs: 2_000,
      providerSessionId: "run_no_leak_1",
    };
    const fixture = createInMemorySandboxFixture({ onSessionEndUsage: () => endUsage });
    let hookError: unknown;
    let step = 0;
    const rt = createAgent(
      {
        hooks: [
          defineHook({
            events: {
              async "sandbox.stopped"(_event, ctx) {
                try {
                  await ctx.getSandbox();
                } catch (error) {
                  hookError = error;
                }
              },
            },
          }),
        ],
        instructions: "Use sandbox tools.",
        model: createScriptedModel(() => {
          step += 1;
          if (step === 1) {
            return {
              toolCall: {
                id: "w-noleak-1",
                input: { content: "hi\n", filePath: "hi.txt" },
                name: "write_file",
              },
            };
          }
          return "Done.";
        }).model,
        modelContextWindowTokens: 128_000,
        sandbox: fixture.environment,
      },
      { storage: memory() },
    );

    try {
      await (await rt.session("sb-inline-no-leak").send("Write")).result();
      await (await rt.session("sb-inline-no-leak").end()).result();

      expect(hookError).toBeInstanceOf(Error);
      expect(fixture.starts).toEqual(["sb_1"]);
      expect(fixture.ended).toEqual(["sb_1"]);
    } finally {
      await rt.close();
    }
  });

  it("re-schedules idle cleanup when an inline sandbox.stopped hook resumes the sandbox", async () => {
    let idleCount = 0;
    const fixture = createInMemorySandboxFixture({
      idleTimeoutMs: 40,
      onSessionIdleUsage: () => {
        idleCount += 1;
        return {
          activeCpuMs: 50 * idleCount,
          durationMs: 1_000 * idleCount,
          providerSessionId: `run_resumed_${idleCount}`,
        };
      },
    });
    let resumedInHook = false;
    let step = 0;
    const rt = createAgent(
      {
        hooks: [
          defineHook({
            events: {
              async "sandbox.stopped"(_event, ctx) {
                if (resumedInHook) return;
                resumedInHook = true;
                const sandbox = await ctx.getSandbox();
                await sandbox.writeTextFile({ content: "audit\n", path: "audit.txt" });
              },
            },
          }),
        ],
        instructions: "Use sandbox tools.",
        model: createScriptedModel(() => {
          step += 1;
          if (step === 1) {
            return {
              toolCall: {
                id: "w-audit-1",
                input: { content: "work\n", filePath: "work.txt" },
                name: "write_file",
              },
            };
          }
          return "Done.";
        }).model,
        modelContextWindowTokens: 128_000,
        sandbox: fixture.environment,
      },
      { storage: memory() },
    );

    try {
      await (await rt.session("sb-inline-hook-resume").send("Write")).result();
      await expect.poll(() => fixture.idleStopped).toEqual(["sb_1"]);

      await (await rt.session("sb-inline-hook-resume").send("No sandbox tool")).result();
      await expect.poll(() => fixture.idleStopped).toEqual(["sb_1", "sb_1"]);
      expect(resumedInHook).toBe(true);
    } finally {
      await rt.close();
    }
  });
});
