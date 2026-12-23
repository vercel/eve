import type { Runtime } from "#channel/types.js";
import { ContextContainer, contextStorage, withoutActiveContextScope } from "#context/container.js";
import {
  agentSessionsOver,
  type LocalAgentSessions,
} from "#execution/agent-sessions/sessions-over.js";
import { remoteReplyHookToken } from "#execution/callback-hook-tokens.js";
import { FRAMEWORK_WORKFLOW_BODIES } from "#hosts/workflow/runtime/framework-workflow-bodies.js";
import type { SessionRuntimeConfig } from "#execution/initial-entry.js";
import type { RunHost } from "#execution/run-host.js";
import type { ToolStubHost } from "#execution/tool-stub-host.js";
import { resumeHookWherever } from "#execution/tools/workflow/resume-hook.js";
import { runWorkflowToolRun } from "#hosts/workflow/tools/run.js";
import {
  workflowToolRunHookToken,
  type StartWorkflowToolRun,
} from "#execution/tools/workflow/start.js";
import type { WorkflowToolRunInput } from "#execution/tools/workflow/types.js";
import { createLogger, logError } from "#context/logging.js";
import { createUlid } from "#shared/ulid.js";
import type { ActorMailbox, ActorTimers } from "./actor.js";
import { lookupCodeWorkflow } from "./code-workflows.js";
import { runWithInProcessWorkflowHost } from "./workflow-shim.js";

const log = createLogger("execution.in-process.runs");
const FRAMEWORK_BODIES = new Map(
  FRAMEWORK_WORKFLOW_BODIES.map(({ body, workflowId }) => [workflowId, body]),
);
const runHookPrefix = (runId: string) => `eve:in-process:${runId}:`;

export type WorkflowFunction = (...args: never[]) => unknown;

export function createInProcessRuns(host: {
  readonly callbackBaseUrl?: string;
  readonly getTurnState?: (
    sessionId: string,
  ) => Promise<import("#shared/active-turn.js").ActiveTurnSnapshot>;
  readonly mailbox: ActorMailbox;
  cross<T>(value: T): Promise<T>;
  readonly timers: ActorTimers;
  readonly toolStubs: ToolStubHost;
  runtimeFor(config: SessionRuntimeConfig): Runtime;
  readonly dispatchSession: Runtime["dispatchSession"];
}) {
  const runs = new Map<
    string,
    { runId: string; hookToken: string; ended: boolean; finished?: Promise<void> }
  >();
  const bodies = new Map<string, WorkflowFunction>();
  const remote =
    host.callbackBaseUrl === undefined
      ? undefined
      : { callbackBaseUrl: () => host.callbackBaseUrl! };
  const local: LocalAgentSessions = {
    async start(prepared, { context }) {
      const started = await withoutActiveContextScope(() =>
        contextStorage.run(new ContextContainer({ localDevRequest: context.localDevRequest }), () =>
          host.runtimeFor(prepared.runtime).createSession(prepared.runInput),
        ),
      );
      return { address: prepared.address(started.sessionId), deliveryId: prepared.deliveryId };
    },
    command: (session, command) =>
      host.dispatchSession({ command, sessionId: session.address.sessionId }),
    commandLate: async (sessionId, command) =>
      void (await host.dispatchSession({ command, sessionId })),
    ...(host.getTurnState !== undefined && { getTurnState: host.getTurnState }),
  };
  const { stopLate } = agentSessionsOver({
    deliveryId: (kind, sessionId) => `agent-session:late:${createUlid()}:${sessionId}:${kind}`,
    local,
    remote,
  });

  const runHost = (runId: string): RunHost => {
    let hooks = 0;
    let deliveries = 0;
    const createHook = <T>(token = `${runHookPrefix(runId)}${String(hooks++)}`) =>
      host.mailbox.openHook<T>(runId, token);
    return {
      runId: () => runId,
      createHook,
      createRemoteReplyHook: async <T>() => {
        const token = remoteReplyHookToken(crypto.randomUUID());
        const release = host.mailbox.reserve(runId, { token });
        const hook = createHook<T>(token);
        return { ...hook, dispose: async () => (release(), await hook.dispose()) };
      },
      sleep: (ms) => host.timers.until(host.timers.now() + ms),
      resumeHook: resumeHookWherever,
      resolveWorkflow: (id) => bodies.get(id) ?? FRAMEWORK_BODIES.get(id) ?? lookupCodeWorkflow(id),
      toolStubs: host.toolStubs,
      agentSessions: agentSessionsOver({
        deliveryId: (kind, sessionId) =>
          `agent-session:${runId}:${String(deliveries++)}:${sessionId}:${kind}`,
        local,
        remote,
      }),
    };
  };

  const startRun: StartWorkflowToolRun = async (input) => {
    const hookToken = input.hookToken ?? workflowToolRunHookToken(input);
    const existing = [...runs.values()].find((candidate) => candidate.hookToken === hookToken);
    if (existing !== undefined) return { hookToken, runId: existing.runId };
    const runId = `wrun_in_process_${createUlid()}`;
    const crossed = await host.cross<WorkflowToolRunInput>({
      ...input,
      hookToken,
    });
    const run: { runId: string; hookToken: string; ended: boolean; finished?: Promise<void> } = {
      ended: false,
      hookToken,
      runId,
    };
    runs.set(runId, run);
    const reservations = [
      host.mailbox.reserve(runId, { token: hookToken }),
      host.mailbox.reserve(runId, { prefix: runHookPrefix(runId) }),
    ];
    const currentRunHost = runHost(runId);
    run.finished = withoutActiveContextScope(() =>
      runWithInProcessWorkflowHost(currentRunHost, () =>
        runWorkflowToolRun(crossed, currentRunHost),
      ),
    )
      .catch((error: unknown) => {
        logError(log, "workflow tool run failed", error, { runId });
      })
      .finally(() => {
        run.ended = true;
        for (const release of reservations) release();
      });
    return { hookToken, runId };
  };

  return {
    startRun,
    stopLate,
    runEnded: (runId: string) => runs.get(runId)?.ended,
    cancelRun(runId: string, reason: string) {
      const run = runs.get(runId);
      if (run === undefined) return undefined;
      if (run.ended) return false;
      void host.mailbox.deliver(run.hookToken, { kind: "end", reason });
      return true;
    },
    registerWorkflow: (workflowId: string, body: WorkflowFunction) =>
      void bodies.set(workflowId, body),
    async stopAll(reason: string) {
      const live = [...runs.values()].filter((run) => !run.ended);
      for (const run of live) void host.mailbox.deliver(run.hookToken, { kind: "end", reason });
      await Promise.all(live.map((run) => run.finished));
    },
  };
}
