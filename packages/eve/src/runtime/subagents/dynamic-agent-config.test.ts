import { describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { digestOf } from "#definitions/memo-version.js";
import type { DynamicRemoteBinding } from "#definitions/remote.js";
import { createMaxStepsHarness } from "#execution/core/max-steps-harness.js";
import {
  normalizeDynamicSubagentAgentConfig,
  resolveDynamicSubagentHarness,
} from "#runtime/subagents/dynamic-agent-config.js";
import type { AgentExperimentalDefinition } from "#shared/agent-definition.js";
import { defineHarness, isHarness } from "#shared/harness-definition.js";

vi.mock("#execution/session-event-stream.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/session-event-stream.js")>()),
  streamSessionLines: async function* () {},
}));

const metadata = async () => ({
  fetchedAt: null,
  models: [
    {
      providers: [
        {
          contextWindowTokens: 128_000,
          provider: "openai",
          providerModelId: "gpt-5.5",
        },
      ],
      slug: "openai/gpt-5.5",
    },
  ],
  providerAliases: {},
});

const normalize = (experimental?: AgentExperimentalDefinition) =>
  normalizeDynamicSubagentAgentConfig({
    modelMetadata: metadata as never,
    name: "coder",
    state: new ContextContainer(),
    value: defineAgent({
      description: "Write code.",
      ...(experimental !== undefined && { experimental }),
      model: "openai/gpt-5.5",
    }),
  });

describe("normalizeDynamicSubagentAgentConfig", () => {
  it("rejects a plain object that did not come from defineAgent()", async () => {
    await expect(
      normalizeDynamicSubagentAgentConfig({
        modelMetadata: undefined as never,
        name: "researcher",
        state: {} as never,
        value: { description: "Perform deep research.", model: "openai/gpt-5.5" },
      }),
    ).rejects.toThrow(
      'Dynamic subagent "researcher" must return defineAgent(...), defineRemoteAgent(...), or null. Wrap a returned agent object in defineAgent({...}) from "eve".',
    );
  });

  it("rejects a selected limits.sessionUsage", async () => {
    await expect(
      normalizeDynamicSubagentAgentConfig({
        modelMetadata: undefined as never,
        name: "researcher",
        state: {} as never,
        value: defineAgent({
          description: "Perform deep research.",
          limits: { sessionUsage: () => true },
          model: "openai/gpt-5.5",
        }),
      }),
    ).rejects.toThrow(
      'The "limits.sessionUsage" field cannot be selected at runtime; the root agent\'s `sessionUsage` applies.',
    );
  });

  it("rejects experimental.workflow on a dynamic subagent", async () => {
    await expect(normalize({ workflow: { retention: "default" } })).rejects.toThrow(
      'The "experimental.workflow" field cannot be selected at runtime.',
    );
  });

  it("serializes experimental.harness variants and eagerToolExecution", async () => {
    expect(
      (
        await normalize({
          eagerToolExecution: true,
          harness: createMaxStepsHarness(500, { onExceed: "wrapUp" }),
        })
      ).experimental,
    ).toEqual({
      eagerToolExecution: true,
      harness: { kind: "max-steps", limit: 500, onExceed: "wrapUp" },
    });
    expect(
      (await normalize({ harness: { replace: createMaxStepsHarness(300) } })).experimental,
    ).toEqual({
      harness: { kind: "max-steps", limit: 300, replace: true },
    });
    expect((await normalize({ harness: createMaxStepsHarness(0.5) })).experimental).toEqual({
      harness: { kind: "max-steps", limit: 1 },
    });
    expect((await normalize({ harness: createMaxStepsHarness(Number.NaN) })).experimental).toEqual({
      harness: { kind: "max-steps", limit: 200 },
    });
    expect((await normalize({ harness: false })).experimental).toEqual({ harness: false });
    expect(
      (await normalize({ harness: defineHarness({ instructions: "Custom." }) })).experimental,
    ).toEqual({ harness: { kind: "resolver" } });
  });

  it("rebuilds custom resolver-backed experimental.harness with restored memos, messages, and parentSessionId", async () => {
    const customHarness = defineHarness({ instructions: "Custom." });
    let seenParentSessionId: string | undefined;
    let seenMessagesCount: number | undefined;
    let returnHarness = true;
    const bundle = {
      graph: {
        nodesByNodeId: new Map([
          [
            "__root__",
            {
              subagentRegistry: {
                dynamicResolvers: [
                  {
                    evaluate: async (ctx: {
                      readonly memo: <T>(key: unknown, fn: () => T) => Promise<T>;
                      readonly messages: () => Promise<readonly unknown[]>;
                      readonly parentSessionId?: string;
                    }) => {
                      seenParentSessionId = ctx.parentSessionId;
                      seenMessagesCount = (await ctx.messages()).length;
                      const tier = await ctx.memo("tier", () => {
                        throw new Error("should restore from memo");
                      });
                      return defineAgent({
                        description: `Tier ${String(tier)}`,
                        ...(returnHarness && { experimental: { harness: customHarness } }),
                        model: "openai/gpt-5.5",
                      });
                    },
                    logicalPath: "subagents/coder/agent.ts",
                    name: "coder",
                    nodeId: "subagents/coder",
                  },
                ],
              },
            },
          ],
        ]),
      },
      nodeId: "subagents/coder",
      turnAgent: { id: "coder" },
    };
    const binding: DynamicRemoteBinding = {
      at: "2026-01-01T00:00:00.000Z",
      channel: { kind: "unknown", metadata: {} },
      memos: { [digestOf("tier")]: "pro" },
      messages: [{ content: "Refactor the parser.", role: "user" }],
      position: 0,
      session: {
        auth: { current: null, initiator: null },
        id: "root::sub::child",
        parent: {
          callId: "call-1",
          rootSessionId: "root",
          sessionId: "root",
          turn: { id: "t-1", sequence: 1 },
        },
      },
    };

    const rebuilt = await resolveDynamicSubagentHarness({
      bundle: bundle as never,
      harness: { binding: binding as never, kind: "resolver", needsMessages: true },
    });
    expect(rebuilt).toBe(customHarness);
    expect(isHarness(rebuilt)).toBe(true);
    expect(seenParentSessionId).toBe("root");
    expect(seenMessagesCount).toBe(1);

    await expect(
      resolveDynamicSubagentHarness({ bundle: bundle as never, harness: { kind: "resolver" } }),
    ).rejects.toThrow("cannot rebuild it from what the parent session kept for its child");

    returnHarness = false;
    await expect(
      resolveDynamicSubagentHarness({
        bundle: bundle as never,
        harness: { binding: binding as never, kind: "resolver" },
      }),
    ).rejects.toThrow("no longer resolves an experimental.harness");
  });
});
