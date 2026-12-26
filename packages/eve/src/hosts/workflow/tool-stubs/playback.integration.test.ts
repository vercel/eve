// @linux-only: tool stub replay on Workflow
import { jsonSchema } from "ai";
import { ContextContainer, contextStorage } from "#context/container.js";
import { resolveCoreHost } from "#context/core-host.js";
import { SessionIdKey, SessionKey, TaskOutputObserverKey, ToolStubsKey } from "#context/keys.js";
import type { HarnessStack } from "#definitions/harness/stack.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessSession } from "#harness/types.js";
import { ToolStubPlaybackKey } from "#execution/session/step-scope/providers/tool-stubs-key.js";
import { toolStubPlayback } from "#execution/tool-stub-host.js";
import { workflowToolStubs } from "#hosts/workflow/host/tool-stubs.js";
import { toolCallModelOutput } from "#execution/tool-port/tool-call-io.js";
import { toolCallContext } from "#testing/tool-output-context.js";
import { createTestSessionState } from "#testing/session-state.js";
import { saveTransition, sessionView, type Transition } from "#harness/session-machine/commit.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { saveContinuations } from "#harness/session-machine/transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { ContinuationWakesKey } from "#execution/core/continuation-driver.js";
import { workflowToolContinuationDriver } from "#execution/tools/workflow/continuation-driver.js";
import {
  readWorkflowToolContinuations,
  WORKFLOW_TOOL_CONTINUATION_KIND,
} from "#execution/tools/workflow/continuation-state.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { withPublished } from "#testing/session-machine.js";
import { HARNESS_STAGE } from "#shared/harness-definition.js";
import { describe, expect, it } from "vitest";
import { start } from "#hosts/workflow/runtime/runtime.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { waitForHook } from "#testing/workflow-test-helpers.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import {
  callToolStubStep,
  readStubFailure,
  readMatchedStubRules,
} from "#hosts/workflow/tool-stubs/steps.js";
import { withToolStub, observeToolOutput } from "#tool-stubs/execute.js";
import { STUB_CONTEXT_KEY } from "#tool-stubs/types.js";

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
      await waitForHook({ runId: run.runId }, { token: "test-stub-playback" });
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
          await waitForHook({ runId: run.runId }, { token });
          const scope = { token, rules, rootSessionId: run.runId };
          await callToolStubStep(scope, {
            callId: `${run.runId}:turn_0:lookup`,
            tool: "lookup",
            input: { value: stubbed ? "stubbed" : "live" },
          });
          const taskId = "lookup-task-1";
          const hookToken = `eve:task:${run.runId}:${taskId}`;
          const baseSession: HarnessSession = {
            compaction: {},
            ...createTestSessionState({ sessionId: run.runId }).snapshot.session,
            history: [],
          };
          const seeded = saveTransition(
            baseSession,
            saveContinuations(sessionView(storedProjection(baseSession.state), baseSession.state), [
              {
                callId: taskId,
                detached: true,
                kind: WORKFLOW_TOOL_CONTINUATION_KIND,
                onSteer: "keep",
                state: {
                  activeCalls: [{ callId: "lookup", turnId: "turn_0" }],
                  hookToken,
                  phase: "detached",
                  resumable: false,
                  runId: "run-lookup-1",
                  started: true,
                  taskId,
                  taskKind: "tool",
                  toolName: "lookup",
                },
                task: {
                  holdsTurn: true,
                  status: "working",
                  taskId,
                  taskKind: "tool",
                  toolName: "lookup",
                  waitingOn: "hook",
                },
                version: 1,
                waiting: { hookTokens: [hookToken] },
              },
            ]),
          );
          const session = JSON.parse(JSON.stringify(seeded)) as HarnessSession;
          const context = new ContextContainer();
          context.set(SessionIdKey, run.runId);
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
            context.setVirtualContext(TaskOutputObserverKey, observeToolOutput);
            const outputError = new Error("Invalid output.");
            const definition: HarnessToolDefinition = {
              name: "lookup",
              description: "Lookup",
              inputSchema: jsonSchema({ type: "object" }),
              toModelOutput: () => {
                throw outputError;
              },
            };
            if (!recover) {
              await expect(
                toolCallModelOutput(
                  toolCallContext(),
                  withToolStub(definition, served),
                  "raw",
                  "lookup",
                ),
              ).rejects.toBe(outputError);
              return;
            }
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
            let current = session;
            enterSessionProjection(context, current.state);
            const store: SessionStore = {
              apply: async (transition) => {
                current = Array.isArray(transition)
                  ? withPublished(current, transition)
                  : saveTransition(current, transition as Transition);
                enterSessionProjection(context, current.state);
              },
              position: () => ({
                sequence: 0,
                sessionStarted: true,
                stepIndex: 0,
                turnId: "turn_0",
              }),
              publish: async () => {},
              session: () => current,
              setSession: (next) => {
                current = next;
                enterSessionProjection(context, current.state);
              },
              view: () => sessionView(storedProjection(current.state), current.state),
            };
            const stepRuntime: StepRuntime = {
              config: { ctx: context, harness: stack, resolveModel: async () => ({}) as never },
              consumeDeferCallerSteeredClear: () => false,
              ctx: context,
              emit: async () => {},
              endsTurn: false,
              finalReplyOnly: false,
              hasDelegatedCaller: false,
              hostPorts: resolveCoreHost({}),
              instrumentation: undefined,
              isFrameworkTool: () => false,
              setFrameworkTools: () => {},
            };
            context.set(ContinuationWakesKey, [
              {
                hookToken,
                payload: {
                  from: {
                    callId: "lookup",
                    input: {},
                    runId: "run-lookup-1",
                    sequence: 0,
                    stepIndex: 0,
                    taskId,
                    toolName: "lookup",
                    turnId: "turn_0",
                  },
                  kind: "outcome",
                  result: { output: "raw", status: "completed" },
                },
              },
            ]);
            const [entry] = readWorkflowToolContinuations(store.session().state).detached;
            await workflowToolContinuationDriver.resume(
              stepRuntime,
              store,
              entry!.continuation.callId,
            );
            expect(
              JSON.stringify(store.session().history) +
                JSON.stringify(store.view().turn.queued?.message ?? ""),
            ).toContain("raw");
            expect(readWorkflowToolContinuations(store.session().state).detached).toEqual([]);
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
});
