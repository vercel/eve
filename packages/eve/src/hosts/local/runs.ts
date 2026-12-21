import type { Runtime } from "#channel/types.js";
import {
  activeAlsContext,
  ContextContainer,
  contextStorage,
  withoutActiveContextScope,
} from "#context/container.js";
import type { WorkflowRunsPort } from "#context/core-host.js";
import { createLogger, logError } from "#context/logging.js";
import {
  agentSessionsOver,
  type LocalAgentSessions,
} from "#execution/agent-sessions/sessions-over.js";
import { remoteReplyHookToken } from "#execution/callback-hook-tokens.js";
import { LiveStepScopeKey } from "#execution/core/step-session.js";
import { deliverWorkflowRunInterrupt, stopRuns } from "#execution/stop-runs.js";
import type { SessionRuntimeConfig } from "#execution/initial-entry.js";
import type { RunHost } from "#execution/run-host.js";
import type { ToolStubHost } from "#execution/tool-stub-host.js";
import { resumeHookWherever } from "#execution/tools/workflow/resume-hook.js";
import { createSessionWorkflowRunsPort } from "#execution/tools/workflow/runs-port.js";
import {
  workflowToolRunHookToken,
  type StartWorkflowToolRun,
} from "#execution/tools/workflow/start.js";
import type { WorkflowToolRunInput } from "#execution/tools/workflow/types.js";
import { FRAMEWORK_WORKFLOW_BODIES } from "#hosts/workflow/runtime/framework-workflow-bodies.js";
import { runWorkflowToolRun } from "#hosts/workflow/tools/run.js";
import { createUlid } from "#shared/ulid.js";
import { lookupCodeWorkflow } from "./code-workflows.js";
import { runWithInProcessWorkflowHost } from "./workflow-shim.js";

const log = createLogger("execution.in-process.runs");
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const FRAMEWORK_BODIES = new Map(
  FRAMEWORK_WORKFLOW_BODIES.map(({ body, workflowId }) => [workflowId, body]),
);
const runHookPrefix = (runId: string) => `eve:in-process:${runId}:`;

export type WorkflowFunction = (...args: never[]) => unknown;

function wakeAll(waiters: Set<() => void>): void {
  for (const resolve of waiters) resolve();
  waiters.clear();
}

function createInProcessTimers(now: () => number) {
  const pending = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;
  const schedule = (deadline: number, onFire: () => void): (() => void) => {
    let active: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const arm = (): void => {
      if (disposed || cancelled) return;
      const timer = setTimeout(
        () => {
          pending.delete(timer);
          if (active === timer) active = undefined;
          if (!disposed && !cancelled) {
            if (deadline - now() > 0) arm();
            else onFire();
          }
        },
        Math.min(Math.max(0, deadline - now()), MAX_TIMEOUT_MS),
      );
      timer.unref?.();
      pending.add((active = timer));
    };
    arm();
    return () => {
      cancelled = true;
      if (!active) return;
      clearTimeout(active);
      pending.delete(active);
      active = undefined;
    };
  };
  return {
    now,
    until: (deadline: number): Promise<void> =>
      disposed
        ? new Promise<void>(() => {})
        : deadline <= now()
          ? Promise.resolve()
          : new Promise<void>((r) => schedule(deadline, r)),
    dispose() {
      disposed = true;
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    },
  };
}

function createInProcessHookMailbox() {
  type Addr<T> = AsyncIterable<T> & {
    owner: string;
    queue: T[];
    waiters: Set<() => void>;
    disposed: boolean;
    accept(payload: unknown): void;
  };
  const held = new Map<string, Addr<unknown>>();
  const opened = new Set<Addr<unknown>>();
  const everHeld = new Set<string>();
  const reservations = new Set<{
    owner: string;
    matches: (t: string) => boolean;
    early: Map<string, unknown[]>;
  }>();
  const lanes = new Map<string, Promise<unknown>>();
  let closed = false;

  const endAddr = (addr: Addr<unknown>): void => {
    addr.disposed = true;
    wakeAll(addr.waiters);
  };
  const close = (token: string, addr: Addr<unknown>): void => {
    endAddr(addr);
    opened.delete(addr);
    if (held.get(token) === addr) held.delete(token);
  };
  const createAddr = <T>(owner: string): Addr<T> => {
    const addr: Addr<T> = {
      disposed: closed,
      owner,
      queue: [],
      waiters: new Set(),
      accept(payload) {
        addr.queue.push(payload as T);
        wakeAll(addr.waiters);
      },
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = addr.queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (addr.disposed) return;
          await new Promise<void>((r) => addr.waiters.add(r));
        }
      },
    };
    opened.add(addr);
    return addr;
  };
  const findReservation = (token: string) => [...reservations].find((r) => r.matches(token));

  return {
    holder: (token: string) => held.get(token)?.owner,
    async deliver(token: string, payload: unknown) {
      const next = (lanes.get(token) ?? Promise.resolve()).then(async () => {
        const holder = held.get(token);
        if (holder !== undefined) {
          holder.accept(payload);
          return { kind: "delivered" as const, owner: holder.owner };
        }
        const res = findReservation(token);
        if (res !== undefined) {
          res.early.set(token, [...(res.early.get(token) ?? []), payload]);
          return { kind: "delivered" as const, owner: res.owner };
        }
        return everHeld.has(token) ? { kind: "gone" as const } : undefined;
      });
      const tail = next.catch(() => {});
      lanes.set(token, tail);
      try {
        return await next;
      } finally {
        if (lanes.get(token) === tail) lanes.delete(token);
      }
    },
    reserve(owner: string, tokens: { readonly prefix: string } | { readonly token: string }) {
      const res = {
        early: new Map<string, unknown[]>(),
        matches:
          "prefix" in tokens
            ? (t: string) => t.startsWith(tokens.prefix)
            : (t: string) => t === tokens.token,
        owner,
      };
      reservations.add(res);
      return () => void reservations.delete(res);
    },
    openHook<T>(owner: string, token: string) {
      const claimed = !held.has(token);
      const hook = createAddr<T>(owner);
      if (claimed) {
        held.set(token, hook);
        everHeld.add(token);
      }
      const res = findReservation(token);
      const early = res?.early.get(token) ?? [];
      res?.early.delete(token);
      for (const item of early) hook.accept(item);
      return {
        token,
        claim: async () => claimed,
        dispose: async () => close(token, hook),
        [Symbol.asyncIterator]: () => hook[Symbol.asyncIterator](),
      };
    },
    closeAll() {
      closed = true;
      for (const open of opened) endAddr(open);
      opened.clear();
      held.clear();
      reservations.clear();
    },
  };
}

export function createInProcessRuns(host: {
  readonly callbackBaseUrl?: string;
  readonly now?: () => number;
  readonly toolStubs: ToolStubHost;
  runtimeFor(config: SessionRuntimeConfig): Runtime;
  readonly dispatchSession: Runtime["dispatchSession"];
}) {
  const mailbox = createInProcessHookMailbox();
  const timers = createInProcessTimers(host.now ?? Date.now);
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
      mailbox.openHook<T>(runId, token);
    return {
      runId: () => runId,
      createHook,
      createRemoteReplyHook: async <T>() => {
        const token = remoteReplyHookToken(crypto.randomUUID());
        const release = mailbox.reserve(runId, { token });
        const hook = createHook<T>(token);
        return { ...hook, dispose: async () => (release(), await hook.dispose()) };
      },
      sleep: (ms) => timers.until(timers.now() + ms),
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

  let startedCount = 0;
  const startRun: StartWorkflowToolRun = async (input) => {
    const hookToken = input.hookToken ?? workflowToolRunHookToken(input);
    const existing = [...runs.values()].find((candidate) => candidate.hookToken === hookToken);
    if (existing !== undefined) return { hookToken, runId: existing.runId };
    startedCount += 1;
    const runId = `wrun_in_process_${createUlid()}`;
    const crossed: WorkflowToolRunInput = { ...input, hookToken };
    const run: { runId: string; hookToken: string; ended: boolean; finished?: Promise<void> } = {
      ended: false,
      hookToken,
      runId,
    };
    runs.set(runId, run);
    const reservations = [
      mailbox.reserve(runId, { token: hookToken }),
      mailbox.reserve(runId, { prefix: runHookPrefix(runId) }),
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

  const portForActiveStep = (): WorkflowRunsPort => {
    const ctx = activeAlsContext();
    const scope = ctx?.get(LiveStepScopeKey);
    if (ctx === undefined || scope === undefined) {
      throw new Error("WorkflowRunsPort requires an active step context.");
    }
    return createSessionWorkflowRunsPort({
      ctx: ctx as ContextContainer,
      session: () => scope.store.session(),
      startRun,
    });
  };

  const workflowRunsPort: WorkflowRunsPort = {
    start: (request) => portForActiveStep().start(request),
    send: (address, command) => portForActiveStep().send(address, command),
    interrupt: (address) => deliverWorkflowRunInterrupt(address),
    stop: (targets, stop, options) =>
      stopRuns(
        targets.map((target) => ({ ends: target.ends, run: target.address })),
        stop,
        options,
      ),
  };

  return {
    startRun,
    stopLate,
    workflowRunsPort,
    startedCount: () => startedCount,
    holdsHook: (token: string) => mailbox.holder(token) !== undefined,
    deliverHook: async (token: string, payload: unknown) =>
      (await mailbox.deliver(token, payload))?.kind,
    runEnded: (runId: string) => runs.get(runId)?.ended,
    cancelRun(runId: string, reason: string) {
      const run = runs.get(runId);
      if (run === undefined) return undefined;
      if (run.ended) return false;
      void mailbox.deliver(run.hookToken, { kind: "end", reason });
      return true;
    },
    registerWorkflow: (workflowId: string, body: WorkflowFunction) =>
      void bodies.set(workflowId, body),
    async waitForIdle() {
      for (;;) {
        const live = [...runs.values()].filter((run) => !run.ended && run.finished !== undefined);
        if (live.length === 0) return;
        await Promise.all(live.map((run) => run.finished));
      }
    },
    async stopAll(reason: string) {
      const live = [...runs.values()].filter((run) => !run.ended);
      for (const run of live) void mailbox.deliver(run.hookToken, { kind: "end", reason });
      await Promise.all(live.map((run) => run.finished));
      mailbox.closeAll();
      timers.dispose();
    },
  };
}
