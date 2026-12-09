// @linux-only: 3-way multi-host differential trajectory oracle (fenced vs local vs workflow)
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { defineDynamic } from "#dynamic/definition.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, toolCallStreamResult } from "#testing/approval-resume.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

import {
  decideScriptedAction,
  generateTrajectory,
  runOnFencedHost,
  runOnLocalHost,
  runOnRuntimeHost,
  type TrajectoryCommand,
} from "./differential-trajectory.js";
import { workflowHost } from "./host-under-test.js";

async function runOnWorkflowHost(name: string, commands: readonly TrajectoryCommand[]) {
  const toolRuns = { deploy: 0, ping: 0 };
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async (options: LanguageModelV4CallOptions) => {
        const action = decideScriptedAction(options.prompt);
        return action.kind === "text"
          ? textStreamResult(action.text)
          : toolCallStreamResult({
              input: JSON.stringify(action.input),
              toolCallId: action.id,
              toolName: action.name,
            });
      },
      modelId: `diff-wf-${name}`,
      provider: "eve-test",
    }),
  );

  const testRuntime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 128_000 })),
      }),
      name: `diff-wf-${name}`,
    },
    instructions: "Follow commands.",
    tools: {
      deploy: defineTool({
        approval: always(),
        description: "Deploy release.",
        execute: async ({ id }: { readonly id: string }) => {
          toolRuns.deploy += 1;
          return { deployed: id, ok: true };
        },
        inputSchema: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
      }),
      ping: defineTool({
        description: "Ping target.",
        execute: async ({ id }: { readonly id: string }) => {
          toolRuns.ping += 1;
          return { ok: true, pinged: id };
        },
        inputSchema: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
      }),
    },
  });

  return await testRuntime.run(async () => {
    const host = await workflowHost.make();
    try {
      return await runOnRuntimeHost(host.runtime, `diff-wf:${name}`, commands, toolRuns, () =>
        host.settled(),
      );
    } finally {
      await host.dispose();
    }
  });
}

describe("3-way differential trajectory oracle: hosts/fenced === hosts/local === hosts/workflow", () => {
  it("produces identical projected outcomes across all three hosts on multi-turn tool, approval, deny, and clear trajectories", async () => {
    const trajectories: ReadonlyArray<readonly [string, readonly TrajectoryCommand[]]> = [
      [
        "tool-approve-clear-deny",
        [
          { kind: "send", mode: "tool" },
          { kind: "send", mode: "approval" },
          { decision: "approve", kind: "answer" },
          { kind: "clear" },
          { kind: "send", mode: "approval" },
          { decision: "deny", kind: "answer" },
        ],
      ],
      ["seeded-1", generateTrajectory(20_262_001, 5)],
      ["seeded-2", generateTrajectory(20_262_002, 5)],
    ];

    for (const [label, commands] of trajectories) {
      const [fenced, local, workflow] = await Promise.all([
        runOnFencedHost(commands),
        runOnLocalHost(commands),
        runOnWorkflowHost(label, commands),
      ]);
      expect(local, `local vs fenced (${label})`).toEqual(fenced);
      expect(workflow, `workflow vs fenced (${label})`).toEqual(fenced);
      expect(workflow.streamViolations).toEqual([]);
    }
  }, 120_000);
});
