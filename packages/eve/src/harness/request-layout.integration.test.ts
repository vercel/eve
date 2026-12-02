// @linux-only: model request assembly; compiled from memory
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import type { Runtime } from "#channel/types.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createWorkflowRuntime } from "#execution/workflow-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import {
  textStreamResult,
  toolCallStreamResult,
  usage as mockUsage,
} from "#internal/testing/approval-resume.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { readStoredTurnState } from "#internal/testing/session-test-helpers.js";
import { defineAgent } from "#public/definitions/agent.js";
import { defineInstructions } from "#public/instructions/index.js";
import { fileMemory, inMemory } from "#public/memory/file/index.js";
import { defineMemory, defineMemoryProvider } from "#public/memory/index.js";
import { defineSkill } from "#public/skills/index.js";
import { defineDynamic as defineDynamicConnection } from "#public/definitions/connections/dynamic.js";
import { defineMcpClientConnection } from "#public/definitions/connections/mcp.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";
import { attachToolBehavior, readToolBehavior } from "#tools/behavior.js";
import { agent as agentTool } from "#tools/framework/agent.js";

type Respond = (
  options: LanguageModelV4CallOptions,
  n: number,
) => ReturnType<typeof textStreamResult>;

function recordingModel(respond: Respond) {
  const calls: {
    readonly prompt: LanguageModelV4CallOptions["prompt"];
    readonly tools: readonly string[];
  }[] = [];
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async (options) => {
        calls.push({
          prompt: options.prompt,
          tools: (options.tools ?? []).map((tool) => tool.name),
        });
        return respond(options, calls.length);
      },
      modelId: "layout",
      provider: "eve-test",
    }),
  );
  return { calls, model };
}

const mod = (logicalPath: string, value: unknown) => ({
  loadNamespace: async () => ({ default: value }),
  logicalPath,
});

const address = (runtime: Runtime, continuationToken: string) =>
  createChannelAddress({
    adapter: { kind: "http" },
    channelName: "http",
    continuationToken,
    runtime,
  });

const dynamicModel = (model: unknown) =>
  defineAgent({
    model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
  } as never);

function normalize(value: unknown): unknown {
  const seen = new Map<string, string>();
  const placeholder = (kind: string, raw: string) => {
    if (kind === "time") return "<time>";
    const key = `${kind}:${raw}`;
    if (!seen.has(key))
      seen.set(key, `<${kind}${[...seen.keys()].filter((k) => k.startsWith(`${kind}:`)).length}>`);
    return seen.get(key)!;
  };
  const patterns: readonly [string, RegExp][] = [
    ["time", /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g],
    ["uuid", /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi],
    ["ulid", /(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g],
    ["request", /(?<=requestId\\?"\s*:\s*\\?")[A-Za-z0-9_-]{12,32}/g],
    ["id", /\b(?:sess|turn|req|call|del|int|task|agent|run|wrun|step|msg|evt)_[A-Za-z0-9]{8,}\b/g],
    ["id", /\b(?:agent|task)-[a-z0-9]{6,}\b/g],
  ];
  const rewrite = (text: string) =>
    patterns.reduce(
      (out, [kind, pattern]) => out.replace(pattern, (raw) => placeholder(kind, raw)),
      text,
    );
  const visit = (entry: unknown, key: string): unknown => {
    if (typeof entry === "string") {
      if (key === "eveVersion") return "<eveVersion>";
      const text = rewrite(entry);
      if (/(?:^|[a-z])(?:Ms|At|Time)$/.test(key) && /^\d+$/.test(text)) return `<${key}>`;
      return text;
    }
    if (typeof entry === "number" && /(?:Ms|At|Time|durationMs|startedAt)$/.test(key))
      return `<${key}>`;
    if (Array.isArray(entry)) return entry.map((item) => visit(item, key));
    if (entry !== null && typeof entry === "object") {
      return Object.fromEntries(
        Object.entries(entry)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([field, item]) => [rewrite(field), visit(item, field)]),
      );
    }
    return entry;
  };
  return visit(value, "");
}

async function storedState(sessionId: string): Promise<unknown> {
  return normalize(await readStoredTurnState(sessionId));
}

async function golden(name: string, value: unknown): Promise<void> {
  await expect(`${JSON.stringify(normalize(value), null, 2)}\n`).toMatchFileSnapshot(
    `./__golden__/request-layout/${name}.json`,
  );
}

async function onWorkflow<T>(fn: (runtime: Runtime) => Promise<T>): Promise<T> {
  return await fn(
    createWorkflowRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    }),
  );
}

describe("what eve sends the model", () => {
  it("assembles instructions, tools, an approval another person interrupts, and a compaction", async () => {
    const script: Respond[] = [
      () => toolCallStreamResult({ input: "{}", toolCallId: "call-lookup", toolName: "lookup" }),
      () => textStreamResult("Three changes."),
      () => toolCallStreamResult({ input: "{}", toolCallId: "call-deploy", toolName: "deploy" }),
      () => textStreamResult("Noted, Bob."),
      () => textStreamResult("Deployed."),
      () => textStreamResult("Summary of the conversation so far."),
      () => textStreamResult("Yes."),
    ];
    const { calls, model } = recordingModel((options, n) => script[n - 1]!(options, n));
    const test = await createTestRuntime({
      agent: { definition: dynamicModel(model), name: "layout-release" },
      modules: [
        mod(
          "instructions/agent.ts",
          defineInstructions({ content: "You are Ada, a release assistant." }),
        ),
        mod(
          "instructions/brief.ts",
          defineInstructions({ content: "Release brief: v2.3 ships Friday.", role: "user" }),
        ),
        mod(
          "instructions/today.ts",
          defineDynamic(() => defineInstructions({ content: "Today is Thursday." })),
        ),
        mod(
          "instructions/viewer.ts",
          defineDynamic(() =>
            defineInstructions({ content: "Alice is on the release team.", role: "user" }),
          ),
        ),
        mod(
          "tools/lookup.ts",
          defineTool({
            description: "Look up a change.",
            execute: async () => ({ changes: 3 }),
            inputSchema: {},
          }),
        ),
        mod(
          "skills/rollback.ts",
          defineSkill({
            content: "Revert the release tag, then redeploy the previous build.",
            description: "Roll a release back.",
            files: { "references/checklist.md": "# Rollback checklist\n" },
          }),
        ),
        mod(
          "tools/deploy.ts",
          defineTool({
            approval: always(),
            description: "Deploy.",
            execute: async () => ({ deployed: true }),
            inputSchema: {},
          }),
        ),
      ],
    });
    await test.run(() =>
      onWorkflow(async (runtime) => {
        const alice = address(runtime, "layout-release");
        const first = await (await alice.send("What's in the release?", { auth: null })).result();
        const asked = await (await alice.send("Deploy it.", { auth: null })).result();
        const mid = await (
          await alice.send("Bob: hold on until QA signs off.", { auth: null })
        ).result();
        const open = [...asked.interactions, ...mid.interactions].filter(
          (i) => i.status === "open",
        );
        await (
          await alice.deliver(
            { answers: [{ interactionId: open[0]!.interactionId, optionId: "approve" }] },
            { auth: null },
          )
        ).result();
        await runtime.dispatchSession({
          command: { deliveryId: "layout-release-compact", kind: "compact" },
          sessionId: first.sessionId,
        });
        await (await alice.send("Did it ship?", { auth: null })).result();
        await golden("release.requests", calls);
        await golden("release.state", await storedState(first.sessionId));
      }),
    );
  });

  it("anchors memory recall before each turn's input and keeps it across a compaction", async () => {
    const { calls, model } = recordingModel((options) => {
      const text = JSON.stringify(options.prompt);
      if (text.includes("CHECKPOINT")) return textStreamResult("Alice asked about QA; it passed.");
      if (text.includes("Is it out?")) return textStreamResult("Yes.");
      return textStreamResult("QA passed.");
    });
    const test = await createTestRuntime({
      agent: { definition: dynamicModel(model), name: "layout-memory" },
      modules: [
        mod(
          "instructions/agent.ts",
          defineInstructions({ content: "You are Ada, a release assistant." }),
        ),
        mod(
          "memory/team.ts",
          defineMemory({
            namespace: "layout-memory",
            provider: defineMemoryProvider({
              recall: {
                "turn.started": async () => ({
                  messages: [{ content: "Alice prefers short answers.", id: "pref" }],
                }),
              },
            }),
            scope: () => "team",
          }),
        ),
      ],
    });
    await test.run(() =>
      onWorkflow(async (runtime) => {
        const alice = address(runtime, "layout-memory");
        const first = await (await alice.send("Did QA pass?", { auth: null })).result();
        await runtime.dispatchSession({
          command: { deliveryId: "layout-memory-compact", kind: "compact" },
          sessionId: first.sessionId,
        });
        await (await alice.send("Is it out?", { auth: null })).result();
        await golden("memory.requests", calls);
        await golden("memory.state", await storedState(first.sessionId));
      }),
    );
  });

  it("keeps the prompt prefix when memory changes and prunes only after successful compaction", async () => {
    const { calls, model } = recordingModel((options) =>
      textStreamResult(
        JSON.stringify(options.prompt).includes("CHECKPOINT") ? "Project summary." : "Noted.",
      ),
    );
    let failCompaction = true;
    const test = await createTestRuntime({
      agent: { definition: dynamicModel(model), name: "layout-memory-append" },
      modules: [
        mod(
          "memory/project.ts",
          defineMemory({
            scope: "team",
            supersede: "append",
            provider: defineMemoryProvider({
              capture: {
                "compaction.requested": async () => {
                  if (failCompaction) throw new Error("Could not capture project history.");
                },
              },
              recall: {
                "turn.started": async ({ turn }) => {
                  if (turn.sequence > 2) return null;
                  return {
                    messages:
                      turn.sequence === 0
                        ? [
                            { id: "owner", content: "Project owner: Alice." },
                            { content: "Project archived on Friday." },
                          ]
                        : [{ id: "owner", content: "Project owner: Bob." }],
                  };
                },
              },
            }),
          }),
        ),
      ],
    });
    await test.run(() =>
      onWorkflow(async (runtime) => {
        const agent = address(runtime, "layout-memory-append");
        const send = async (text: string) => (await agent.send(text, { auth: null })).result();
        const first = await send("Who owns the project?");
        const original = calls.at(-1)!.prompt;
        await send("Who is responsible now?");
        const updated = calls.at(-1)!.prompt;
        expect(updated.slice(0, original.length)).toEqual(original);
        const memory = (prompt: typeof updated) =>
          JSON.stringify(prompt.filter(({ role }) => role === "user"));
        const updates = Array.from(
          memory(updated).matchAll(
            /Memory record (\S+)\. Use only the latest version of this record\..*?Project owner: (Alice|Bob)\./g,
          ),
        );
        expect(updates.map((match) => match[2])).toEqual(["Alice", "Bob"]);
        expect(updates[1]?.[1]).toBe(updates[0]?.[1]);

        const compact = (deliveryId: string) =>
          runtime.dispatchSession({
            command: { deliveryId, kind: "compact" },
            sessionId: first.sessionId,
          });
        await compact("layout-memory-append-failed");
        await send("Can you confirm the owner?");
        const afterFailure = memory(calls.at(-1)!.prompt);
        expect(afterFailure).toContain("Project owner: Alice.");
        expect(afterFailure.match(/Project owner: Bob\./g)).toHaveLength(1);

        failCompaction = false;
        await compact("layout-memory-append-completed");
        await send("Review the project details.");
        const afterCompaction = memory(calls.at(-1)!.prompt);
        expect(afterCompaction).not.toContain("Project owner: Alice.");
        expect(afterCompaction.match(/Project owner: Bob\./g)).toHaveLength(1);
        expect(afterCompaction).toContain("Project archived on Friday.");
      }),
    );
  });

  it("preserves recalled memory before signed thinking blocks under default supersede and prunes on compaction", async () => {
    const signedPrefixes = new Map<string, string>();
    const mismatches: string[] = [];
    const signedStream = (
      signature: string,
      body:
        | { readonly kind: "text"; readonly text: string }
        | {
            readonly input: string;
            readonly kind: "tool";
            readonly toolCallId: string;
            readonly toolName: string;
          },
    ): ReturnType<typeof textStreamResult> => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          { id: "think", type: "reasoning-start" },
          { delta: "Considering memory.", id: "think", type: "reasoning-delta" },
          {
            id: "think",
            providerMetadata: { anthropic: { signature } },
            type: "reasoning-end",
          },
          ...(body.kind === "text"
            ? [
                { id: "answer", type: "text-start" as const },
                { delta: body.text, id: "answer", type: "text-delta" as const },
                { id: "answer", type: "text-end" as const },
              ]
            : [
                {
                  input: body.input,
                  toolCallId: body.toolCallId,
                  toolName: body.toolName,
                  type: "tool-call" as const,
                },
              ]),
          {
            finishReason: {
              raw: undefined,
              unified: body.kind === "tool" ? ("tool-calls" as const) : ("stop" as const),
            },
            type: "finish",
            usage: mockUsage,
          },
        ],
      }),
    });

    const { calls, model } = recordingModel((options, n) => {
      const promptText = JSON.stringify(options.prompt);
      if (promptText.includes("CHECKPOINT")) return textStreamResult("Language summary.");
      for (let i = 0; i < options.prompt.length; i += 1) {
        const message = options.prompt[i]!;
        if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
          if (part.type !== "reasoning") continue;
          const anthropic = part.providerOptions?.anthropic;
          const signature =
            anthropic && typeof anthropic === "object" && "signature" in anthropic
              ? anthropic.signature
              : undefined;
          if (typeof signature !== "string") continue;
          const expected = signedPrefixes.get(signature);
          const actual = JSON.stringify(options.prompt.slice(0, i));
          if (expected !== actual) {
            mismatches.push(`call ${n} message ${i} signature ${signature}`);
          }
        }
      }
      const signature = `sig-${n}`;
      signedPrefixes.set(signature, JSON.stringify(options.prompt));
      const last = options.prompt.at(-1);
      const lastText = JSON.stringify(last);
      if (lastText.includes("Seed Spanish")) {
        return signedStream(signature, {
          input: JSON.stringify({ text: "Prefers Spanish." }),
          kind: "tool",
          toolCallId: "call-seed",
          toolName: "notes__save_memory",
        });
      }
      if (lastText.includes("Save French")) {
        return signedStream(signature, {
          input: JSON.stringify({ text: "Prefers French." }),
          kind: "tool",
          toolCallId: "call-save-french",
          toolName: "notes__save_memory",
        });
      }
      if (lastText.includes("Check preferences")) {
        return signedStream(signature, {
          input: JSON.stringify({}),
          kind: "tool",
          toolCallId: "call-check",
          toolName: "check_status",
        });
      }
      return signedStream(signature, { kind: "text", text: "Noted." });
    });

    const backend = inMemory();
    const test = await createTestRuntime({
      agent: { definition: dynamicModel(model), name: "layout-memory-signed-thinking" },
      modules: [
        mod(
          "memory/notes.ts",
          defineMemory({
            provider: fileMemory({ backend }),
            scope: "alice",
          }),
        ),
        mod(
          "tools/check_status.ts",
          defineTool({
            description: "Return status.",
            execute: async () => ({ ok: true }),
            inputSchema: {},
          }),
        ),
      ],
    });
    await test.run(() =>
      onWorkflow(async (runtime) => {
        const seed = address(runtime, "layout-memory-signed-seed");
        await (await seed.send("Seed Spanish.", { auth: null })).result();

        const agent = address(runtime, "layout-memory-signed-main");
        const send = async (text: string) => (await agent.send(text, { auth: null })).result();
        const turn0 = await send("Hello.");
        const turn0Prompt = calls.at(-1)!.prompt;
        await send("Save French.");
        await send("Check preferences.");
        const turn2Step2Prompt = calls.at(-1)!.prompt;

        expect(mismatches).toEqual([]);
        expect(turn2Step2Prompt.slice(0, turn0Prompt.length)).toEqual(turn0Prompt);
        const turn2Users = JSON.stringify(
          turn2Step2Prompt.filter((message) => message.role === "user"),
        );
        expect(turn2Users).toContain("0: Prefers Spanish.");
        expect(turn2Users).toContain("1: Prefers French.");
        expect(turn2Users).toContain("Use only the latest version of this record.");

        await runtime.dispatchSession({
          command: { deliveryId: "layout-memory-signed-compact", kind: "compact" },
          sessionId: turn0.sessionId,
        });
        await send("Confirm preferences.");
        const afterCompaction = JSON.stringify(
          calls.at(-1)!.prompt.filter((message) => message.role === "user"),
        );
        expect(afterCompaction.match(/# Persistent memories for notes/g)).toHaveLength(1);
        expect(afterCompaction).toContain("1: Prefers French.");
      }),
    );
  });

  it.each([false, true])(
    "reports a background task's listing and result to the dynamic model and its call (failed evaluation: %s)",
    async (failEvaluation) => {
      let dynamicMessages = "";
      let failedPreview: string | undefined;
      const name = failEvaluation ? "layout-tasks-recovery" : "layout-tasks";
      const rootCalls: { dynamicMessages: string; modelMessages: string }[] = [];
      const projections: unknown[] = [];
      const { calls, model } = recordingModel((options) => {
        const all = JSON.stringify(options.prompt.filter((message) => message.role !== "system"));
        if (!all.includes("Did QA pass?")) return textStreamResult("QA passed.");
        rootCalls.push({ dynamicMessages, modelMessages: all });
        if (all.includes("<task_result id=")) {
          return textStreamResult("QA passed, so we can ship.");
        }
        if (options.prompt.some((message) => message.role === "tool"))
          return textStreamResult("QA is still being checked.");
        return toolCallStreamResult({
          input: JSON.stringify({ message: "Check the QA status." }),
          toolCallId: "call-agent",
          toolName: "agent",
        });
      });
      const test = await createTestRuntime({
        agent: {
          definition: defineAgent({
            model: defineDynamic(async (ctx) => {
              if (ctx.session.parent === undefined) {
                dynamicMessages = JSON.stringify(await ctx.messages());
                if (
                  failEvaluation &&
                  failedPreview === undefined &&
                  dynamicMessages.includes("<task_result id=")
                ) {
                  failedPreview = dynamicMessages;
                  throw new Error("Could not choose the model for the QA result.");
                }
              }
              return { model, modelContextWindowTokens: 200_000 };
            }),
          } as never),
          name,
        },
        modules: [
          mod(
            "tools/agent.ts",
            attachToolBehavior(
              {
                ...agentTool,
                toModelOutput: (output: unknown) => {
                  projections.push(output);
                  return {
                    type: "text" as const,
                    value:
                      projections.length === 1
                        ? "QA passed."
                        : `QA passed. (projection ${projections.length})`,
                  };
                },
              },
              readToolBehavior(agentTool)!,
            ),
          ),
          mod(
            "instructions/agent.ts",
            defineInstructions({ content: "You are Ada, a release assistant." }),
          ),
        ],
      });
      await test.run(async () => {
        const runtime = createWorkflowRuntime({
          compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
        });
        const alice = address(runtime, name);
        await (await alice.send("Did QA pass?", { auth: null })).result();
        if (failEvaluation) {
          await (await alice.send("Please share the QA result.", { auth: null })).result();
        }
      });
      expect(
        rootCalls.some(({ modelMessages }) => modelMessages.includes("<task_result id=")),
      ).toBe(true);
      for (const { dynamicMessages, modelMessages } of rootCalls) {
        for (const pattern of [
          /\[Tasks\][\s\S]*?<\/tasks>(?:\\n<idle>[\s\S]*?<\/idle>)?/g,
          /<task_result id=[\s\S]*?<\/task_result>/g,
        ]) {
          expect(dynamicMessages.match(pattern) ?? []).toEqual(modelMessages.match(pattern) ?? []);
        }
      }
      expect(projections).toHaveLength(failEvaluation ? 2 : 1);
      if (failEvaluation) {
        expect(failedPreview).toContain("<task_result id=");
        expect(failedPreview).toContain("QA passed.");
        expect(rootCalls.at(-1)?.modelMessages).toContain("QA passed. (projection 2)");
      } else {
        await golden("tasks.requests", calls);
      }
    },
  );

  it("lists the agent's connections, static and dynamic, behind eve's catalog tools", async () => {
    const { calls, model } = recordingModel(() =>
      textStreamResult("I can reach Linear and Notion."),
    );
    const test = await createTestRuntime({
      agent: { definition: dynamicModel(model), name: "layout-connections" },
      modules: [
        mod(
          "instructions/agent.ts",
          defineInstructions({ content: "You are Ada, a release assistant." }),
        ),
        mod(
          "connections/linear.ts",
          defineMcpClientConnection({
            description: "Linear issues for the release team.",
            url: "https://mcp.linear.example/mcp",
          }),
        ),
        mod(
          "connections/notion.ts",
          defineDynamicConnection(() =>
            defineMcpClientConnection({
              description: "Alice's Notion workspace.",
              url: "https://mcp.notion.example/mcp",
            }),
          ),
        ),
      ],
    });
    await test.run(() =>
      onWorkflow(async (runtime) => {
        const alice = address(runtime, "layout-connections");
        const first = await (await alice.send("What can you reach?", { auth: null })).result();
        await (await alice.send("Thanks.", { auth: null })).result();
        await golden("connections.requests", calls);
        await golden("connections.state", await storedState(first.sessionId));
      }),
    );
  });
});
