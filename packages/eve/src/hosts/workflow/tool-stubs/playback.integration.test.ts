// @linux-only: tool stub replay on Workflow
import { jsonSchema } from "ai";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey, SessionKey, TaskOutputObserverKey, ToolStubsKey } from "#context/keys.js";
import type { HarnessStack } from "#definitions/harness/stack.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessSession } from "#harness/types.js";
import { previewPrompt } from "#execution/step/prompt.js";
import { ToolStubPlaybackKey } from "#execution/session/step-scope/providers/tool-stubs-key.js";
import { toolStubPlayback } from "#execution/tool-stub-host.js";
import { workflowToolStubs } from "#hosts/workflow/host/tool-stubs.js";
import { appendTaskContext } from "#execution/tasks/model-step.js";
import { toolCallModelOutput } from "#execution/tool-port/tool-call-io.js";
import { toolCallContext } from "#testing/tool-output-context.js";
import { toolOutputContext } from "#testing/tool-output-context.js";
import {
  createTask,
  readTaskTable,
  settleTaskCalls,
  writeTaskTable,
} from "#execution/tasks/table.js";
import { createTestSessionState } from "#testing/session-state.js";
import { HARNESS_STAGE } from "#shared/harness-definition.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { describe, expect, it } from "vitest";
import { getHookByToken, start } from "#hosts/workflow/runtime/runtime.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import {
  callToolStubStep,
  readStubFailure,
  readMatchedStubRules,
} from "#hosts/workflow/tool-stubs/steps.js";
import { withToolStub, observeToolOutput } from "#tool-stubs/execute.js";
import { STUB_CONTEXT_KEY } from "#tool-stubs/types.js";

async function waitForStubPlaybackHook(sessionId: string, token: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const hook = await getHookByToken(token);
      const metadata = (await hook.metadata) as { readonly sessionId?: unknown } | undefined;
      if (metadata?.sessionId === sessionId) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for stub playback hook "${token}" for session "${sessionId}".`);
}

describe("durable tool stub playback", () => {
  it("allocates concurrent calls once and reuses an earlier result after later workflow resumes", async () => {
    const runtime = await createTestRuntime({ agent: { name: "stub-playback" } });
    await runtime.run(async () => {
      const rules = [
        {
          id: "list",
          tool: "list_tasks",
          outcomes: [{ throw: { message: "Task service unavailable" } }, { response: ["dog"] }],
        },
      ] as const;
      const run = await start(workflowEntry, [
        {
          kind: "initial",
          ownerDeploymentId: "dpl_inline",
          input: {},
          serializedContext: {
            ...buildSerializedContext({ channelKind: "http" }),
            [STUB_CONTEXT_KEY]: { token: "test-stub-playback", rules },
          },
        },
      ]);
      await waitForStubPlaybackHook(run.runId, "test-stub-playback");
      const scope = {
        token: "test-stub-playback",
        rootSessionId: run.runId,
        rules,
      };
      expect(await readMatchedStubRules(run.runId)).toEqual([]);
      const call = { tool: "list_tasks", input: {} };
      const outputs = await Promise.all([
        callToolStubStep(scope, { ...call, callId: "root:first" }),
        callToolStubStep(scope, { ...call, callId: "child:second" }),
      ]);
      expect(
        outputs.map((result) => (result.kind === "stub" ? result.position : null)).sort(),
      ).toEqual([0, 1]);
      expect(await callToolStubStep(scope, { ...call, callId: "root:first" })).toEqual(outputs[0]);
      expect(await callToolStubStep(scope, { ...call, callId: "root:third" })).toEqual({
        kind: "stub",
        ruleId: "list",
        position: 1,
        outcome: { response: ["dog"] },
      });
      expect(await readStubFailure(run.runId)).toBeUndefined();
      expect(await readMatchedStubRules(run.runId)).toEqual(["list"]);
    });
  });
  it.each([
    { stubbed: true, reportingFails: false, recover: true },
    { stubbed: false, reportingFails: false, recover: true },
    { stubbed: true, reportingFails: true, recover: true },
    { stubbed: true, reportingFails: true, recover: false },
  ])(
    "preserves output errors and recovery without passing an unverifiable eval: %j",
    async ({ stubbed, reportingFails, recover }) => {
      const runtime = await createTestRuntime();
      await runtime.run(async () => {
        const rules = [
          {
            id: "task",
            tool: "lookup",
            match: { value: { const: "stubbed" } },
            outcome: { response: "raw" },
          },
        ];
        const token = "delayed-task-projection";
        const run = await start(workflowEntry, [
          {
            kind: "initial",
            ownerDeploymentId: "dpl_inline",
            input: {},
            serializedContext: {
              ...buildSerializedContext({ channelKind: "http" }),
              [STUB_CONTEXT_KEY]: { token, rules },
            },
          },
        ]);
        try {
          await waitForStubPlaybackHook(run.runId, token);
          const scope = { token, rules, rootSessionId: run.runId };
          await callToolStubStep(scope, {
            callId: `${run.runId}:turn_0:lookup`,
            tool: "lookup",
            input: { value: stubbed ? "stubbed" : "live" },
          });
          const task = createTask(readTaskTable(undefined), {
            callId: "lookup",
            kind: "tool",
            name: "lookup",
            resumable: false,
            turnId: "turn_0",
          });
          const { table } = settleTaskCalls(task.table, {
            taskId: task.taskId,
            callIds: ["lookup"],
            outcome: { status: "completed", output: "raw" },
          });
          const session = JSON.parse(
            JSON.stringify(
              writeTaskTable(
                createTestSessionState({ sessionId: run.runId }).snapshot.session,
                table,
              ),
            ),
          );
          const context = new ContextContainer();
          context.set(SessionKey, {
            sessionId: run.runId,
            turn: { id: "turn_1", sequence: 1 },
            auth: { current: null, initiator: null },
          });
          await contextStorage.run(context, async () => {
            const served = reportingFails ? { ...scope, token: "unavailable-playback" } : scope;
            context.set(ToolStubsKey, served);
            context.setVirtualContext(
              ToolStubPlaybackKey,
              toolStubPlayback(workflowToolStubs, served),
            );
            const outputError = new Error("Invalid output.");
            const definition = {
              name: "lookup",
              description: "Lookup",
              inputSchema: jsonSchema({ type: "object" }),
              toModelOutput: () => {
                throw outputError;
              },
            };
            if (!recover) {
              await expect(
                toolCallModelOutput(toolCallContext(), withToolStub(definition), "raw", "lookup"),
              ).rejects.toBe(outputError);
              return;
            }
            const delivered = await appendTaskContext({
              session,
              messages: [],
              outputContext: toolOutputContext,
              tools: new Map([["lookup", definition]]),
            });
            expect(JSON.stringify(delivered.messages)).toContain("raw");
            expect(readTaskTable(delivered.session.state).tasks[0]?.results).toEqual([]);
          });
          if (reportingFails) {
            expect(await run.status).toBe("cancelled");
            expect(await readStubFailure(run.runId)).toBe(
              "Tool stub session failed before verification.",
            );
          } else {
            expect(await readStubFailure(run.runId)).toBe(
              stubbed ? 'Stubbed tool "lookup" failed during output processing.' : undefined,
            );
          }
        } finally {
          if ((await run.status) !== "cancelled") await run.cancel();
        }
      });
    },
  );
  it("records a task-output projection failure through the prompt's task-output observer", async () => {
    const runtime = await createTestRuntime();
    await runtime.run(async () => {
      const rules = [{ id: "task", tool: "lookup", outcome: { response: "raw" } }] as const;
      const token = "prompt-task-observer";
      const run = await start(workflowEntry, [
        {
          kind: "initial",
          ownerDeploymentId: "dpl_inline",
          input: {},
          serializedContext: {
            ...buildSerializedContext({ channelKind: "http" }),
            [STUB_CONTEXT_KEY]: { token, rules },
          },
        },
      ]);
      try {
        await waitForHook({ runId: run.runId }, { token });
        const scope = { token, rules, rootSessionId: run.runId };
        await callToolStubStep(scope, {
          callId: `${run.runId}:turn_0:lookup`,
          tool: "lookup",
          input: {},
        });
        const task = createTask(readTaskTable(undefined), {
          callId: "lookup",
          kind: "tool",
          name: "lookup",
          resumable: false,
          turnId: "turn_0",
        });
        const { table } = settleTaskCalls(task.table, {
          callIds: ["lookup"],
          outcome: { status: "completed", output: "raw" },
          taskId: task.taskId,
        });
        const session = {
          ...createTestSessionState({ sessionId: run.runId }).snapshot.session,
          history: [],
        };
        const snapshot = JSON.parse(
          JSON.stringify(writeTaskTable(session, table)),
        ) as HarnessSession;
        const definition: HarnessToolDefinition = {
          description: "Lookup",
          inputSchema: jsonSchema({ type: "object" }),
          name: "lookup",
          toModelOutput: () => {
            throw new Error("Invalid output.");
          },
        };
        const stack: HarnessStack = {
          activeStages: HARNESS_STAGE.tools,
          layers: [
            {
              label: "test:lookup",
              resolveTools: async (_run, below) => {
                const resolved = await below();
                return {
                  ...resolved,
                  entries: new Map(resolved.entries).set("lookup", { definition }),
                };
              },
            },
          ],
          naked: false,
        };
        const context = new ContextContainer();
        context.set(SessionKey, {
          auth: { current: null, initiator: null },
          sessionId: run.runId,
          turn: { id: "turn_1", sequence: 1 },
        });
        context.set(SessionIdKey, run.runId);
        context.set(SessionAgentKey, { harness: async () => stack } as never);
        await contextStorage.run(context, async () => {
          context.set(ToolStubsKey, scope);
          context.setVirtualContext(
            ToolStubPlaybackKey,
            toolStubPlayback(workflowToolStubs, scope),
          );
          context.setVirtualContext(TaskOutputObserverKey, observeToolOutput);
          const prepared = await previewPrompt(
            {
              config: { harness: stack },
              ctx: context,
              finalReplyOnly: false,
              session: snapshot,
            },
            {
              clientContext: undefined,
              ephemeral: [],
              hasUserMessage: false,
              message: undefined,
              messages: [],
              storedClientContext: undefined,
              turnId: "turn_1",
            },
          );
          expect(JSON.stringify(prepared.messages)).toContain("raw");
        });
        expect(await readStubFailure(run.runId)).toBe(
          'Stubbed tool "lookup" failed during output processing.',
        );
      } finally {
        if ((await run.status) !== "cancelled") await run.cancel();
      }
    });
  });
});
