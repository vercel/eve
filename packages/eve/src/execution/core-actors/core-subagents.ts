import type { ToolResultPart } from "ai";

import { contextStorage } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import {
  CORE_SUBAGENT_TOOL_NAME,
  createCoreAgent,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import {
  continuationsOfKind,
  findContinuation,
  replaceContinuation,
  settleContinuationCall,
  type ContinuationDriver,
} from "#execution/continuation-driver.js";
import type { HostPorts } from "#execution/core-host.js";
import {
  createBuiltinDurableDriver,
  extractBuiltinDurableBodies,
} from "#execution/core-actors/durable-tools.js";
import {
  createFencedActorRuntime,
  type ActorDeliverResult,
  type FencedActorConfig,
  type FencedActorRuntime,
} from "#execution/core-actors/fenced-actor.js";
import { loadHistoryChunks, type SessionRecord } from "#execution/core-actors/session-record.js";
import type { SessionStorage } from "#execution/core-actors/storage.js";
import { parkSession, type SessionStore, type StepRuntime } from "#execution/step-session.js";
import { resolveAssistantStepText } from "#harness/messages.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { StepResult } from "#harness/types.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";

export const CORE_SUBAGENT_CONTINUATION_KIND = "core-subagent";

const CANCELLED = "The subagent call was cancelled before it finished.";
const FAILED = "Subagent failed.";
const SUBAGENT_SESSION_MARKER = "::sub::";
const childIdOf = (parentId: string, callId: string) =>
  `${parentId}${SUBAGENT_SESSION_MARKER}${callId}`;
const rootSessionIdOf = (sessionId: string): string | undefined => {
  const index = sessionId.indexOf(SUBAGENT_SESSION_MARKER);
  return index > 0 ? sessionId.slice(0, index) : undefined;
};
const positiveUsageOf = (record: SessionRecord | undefined): TokenUsage | undefined => {
  const u = record?.state ? storedProjection(record.state).view.usage.total : undefined;
  return u && Object.values(u).some((n) => typeof n === "number" && n > 0) ? u : undefined;
};
const err = (value: string): ToolResultPart["output"] => ({ type: "error-text", value });

export interface CoreSubagentDriverOptions {
  readonly storage: SessionStorage;
  readonly capabilities?: FencedActorConfig["capabilities"];
  readonly hostPorts?: HostPorts;
  readonly leaseMs?: number;
  readonly now?: () => number;
  readonly onEvent?: FencedActorConfig["onEvent"];
}

function readEntry(store: SessionStore, callId: string) {
  const entry = findContinuation(store, callId, CORE_SUBAGENT_CONTINUATION_KIND);
  const raw = entry && isObject(entry.state) ? entry.state : undefined;
  if (!entry || !raw || typeof raw.prompt !== "string" || typeof raw.target !== "string") return;
  const parentId = store.session().sessionId;
  if (!parentId) throw new Error("Cannot run a core subagent without a parent sessionId.");
  const childSessionId =
    typeof raw.childSessionId === "string" && raw.childSessionId
      ? raw.childSessionId
      : childIdOf(parentId, callId);
  const deliveryId =
    typeof raw.deliveryId === "string" && raw.deliveryId
      ? raw.deliveryId
      : `subagent:${store.position().turnId ?? "turn"}:${callId}`;
  return { childSessionId, deliveryId, entry, parentId, prompt: raw.prompt, target: raw.target };
}

async function childOutputOf(
  storage: SessionStorage,
  delivered: ActorDeliverResult,
  record: SessionRecord | undefined,
  view: ReturnType<typeof storedProjection>["view"] | undefined,
): Promise<ToolResultPart["output"]> {
  if (delivered.cancelled) return err(CANCELLED);
  const turn = delivered.settledTurn;
  if (turn) {
    return turn.isError
      ? err(typeof turn.output === "string" ? turn.output : JSON.stringify(turn.output ?? FAILED))
      : typeof turn.output === "string"
        ? { type: "text", value: turn.output }
        : { type: "json", value: (turn.output ?? null) as JsonValue };
  }
  const latest = view?.session.latestTurnId ? view.turns[view.session.latestTurnId] : undefined;
  if (latest?.outcome === "failed") return err(latest.error?.message ?? FAILED);
  if (latest?.outcome === "cancelled") return err(CANCELLED);
  return {
    type: "text",
    value:
      resolveAssistantStepText(
        record ? await loadHistoryChunks(storage, record.historyChunkIds) : [],
        "",
      ) ?? "",
  };
}

const driverOptionsOf = (options: CoreSubagentDriverOptions): CoreSubagentDriverOptions => ({
  capabilities: options.capabilities,
  hostPorts: options.hostPorts,
  leaseMs: options.leaseMs,
  now: options.now,
  onEvent: options.onEvent,
  storage: options.storage,
});

export function createCoreActorRuntime(
  agent: CoreAgentInput,
  options: CoreSubagentDriverOptions & {
    readonly continuations?: readonly ContinuationDriver[];
    readonly subagentRuntime?: true;
  },
): FencedActorRuntime {
  const core = createCoreAgent(agent);
  const continuations = [...(options.continuations ?? [])];
  const durable = extractBuiltinDurableBodies(agent.tools);
  if (Object.keys(durable).length > 0) {
    continuations.push(createBuiltinDurableDriver(durable, { now: options.now }));
  }
  if (agent.subagents && Object.keys(agent.subagents).length > 0) {
    continuations.push(createCoreSubagentDriver(agent.subagents, driverOptionsOf(options)));
  }
  const actor = createFencedActorRuntime({
    ...options,
    agent: core.agent,
    continuations,
    resolveModel: core.resolveModel,
    rootSessionIdOf,
    tools: core.tools,
  });
  return {
    ...actor,
    scanDueAlarms: async (at?: number) =>
      (await actor.scanDueAlarms(at)).filter((id) => !id.includes(SUBAGENT_SESSION_MARKER)),
    wake: async (sessionId, wakeOptions) => {
      if (options.subagentRuntime !== true && sessionId.includes(SUBAGENT_SESSION_MARKER)) {
        throw new Error(
          `Cannot wake subagent session "${sessionId}" directly through a root actor runtime.`,
        );
      }
      return await actor.wake(sessionId, wakeOptions);
    },
  };
}

export function createCoreSubagentDriver(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  options: CoreSubagentDriverOptions,
): ContinuationDriver {
  const runtimes = new Map<string, FencedActorRuntime>();
  const now = options.now ?? (() => Date.now());
  const childOptions = {
    ...driverOptionsOf(options),
    capabilities: { ...options.capabilities, requestInput: false },
    subagentRuntime: true as const,
  };

  function runtimeFor(target: string): FencedActorRuntime | undefined {
    if (!Object.hasOwn(subagents, target)) return undefined;
    let child = runtimes.get(target);
    if (!child) {
      const def = subagents[target]!;
      child = createCoreActorRuntime(
        { ...def, id: def.id ?? target, name: def.name ?? target },
        childOptions,
      );
      runtimes.set(target, child);
    }
    return child;
  }

  return {
    async cancel(runtime, store, callId) {
      const found = readEntry(store, callId);
      let usage: TokenUsage | undefined;
      if (found) {
        const child = runtimeFor(found.target);
        if (child) {
          await child.cancel(found.childSessionId);
          usage = positiveUsageOf(await child.getRecord(found.childSessionId));
        }
      }
      await settleContinuationCall(
        runtime,
        store,
        callId,
        CORE_SUBAGENT_TOOL_NAME,
        err(CANCELLED),
        usage,
      );
    },

    inspect: (_runtime, store) => continuationsOfKind(store, CORE_SUBAGENT_CONTINUATION_KIND),

    kind: CORE_SUBAGENT_CONTINUATION_KIND,

    async resume(runtime: StepRuntime, store: SessionStore, callId: string): Promise<StepResult> {
      const found = readEntry(store, callId);
      if (!found) return { outcome: { kind: "continue" }, session: store.session() };
      const { deliveryId, entry, parentId, prompt, target } = found;
      let { childSessionId } = found;
      const done = async (
        output: ToolResultPart["output"],
        usage?: TokenUsage,
      ): Promise<StepResult> => {
        await settleContinuationCall(
          runtime,
          store,
          callId,
          CORE_SUBAGENT_TOOL_NAME,
          output,
          usage,
        );
        return { outcome: { kind: "continue" }, session: store.session() };
      };
      const child = runtimeFor(target);
      if (!child) return await done(err(`Unknown subagent "${target}".`));

      const existing = await child.getRecord(childSessionId);
      const belongsToOtherTurn =
        existing !== undefined &&
        existing.deliveredIds?.includes(deliveryId) !== true &&
        !existing.pendingInputs.some(
          (pending) => pending.deliveries?.some((d) => d.deliveryId === deliveryId) === true,
        );
      if (belongsToOtherTurn) {
        const turnTag = store.position().turnId ?? `seq_${store.position().sequence}`;
        childSessionId = childIdOf(parentId, `${turnTag}:${callId}`);
        await replaceContinuation(store, {
          ...entry,
          state: { childSessionId, deliveryId, prompt, target },
        });
      }

      const abortSignal = runtime.config.abortSignal;
      const opts = { abortSignal };
      let delivered = await child.deliver(
        childSessionId,
        {
          deliveries: [{ deliveryId, parts: [{ kind: "text", text: prompt }] }],
          message: prompt,
        },
        opts,
      );
      throwIfTurnAborted(abortSignal);
      if (delivered.duplicate && delivered.status !== "idle") {
        const woken = await child.wake(childSessionId, opts);
        throwIfTurnAborted(abortSignal);
        if (woken) delivered = woken;
      }

      const record = await child.getRecord(childSessionId);
      if (delivered.status !== "idle") {
        const wakeAt =
          delivered.status === "running"
            ? (record?.leaseExpiresAt ?? now() + 1_000)
            : (delivered.wakeAt ?? record?.wakeAt);
        if (wakeAt === undefined) {
          await child.cancel(childSessionId);
          return await done(
            err(`Subagent "${target}" requires input, which cannot be relayed.`),
            positiveUsageOf(await child.getRecord(childSessionId)),
          );
        }
        const { waiting: _stale, ...unparked } = entry;
        await replaceContinuation(store, {
          ...unparked,
          state: { childSessionId, deliveryId, prompt, target },
          waiting: { wakeAt },
        });
        return parkSession(runtime, store, wakeAt);
      }

      const view = record?.state ? storedProjection(record.state).view : undefined;
      const u = view?.usage.total;
      const usage =
        u && Object.values(u).some((n) => typeof n === "number" && n > 0) ? u : undefined;
      return await done(await childOutputOf(options.storage, delivered, record, view), usage);
    },

    start(input) {
      if (input.toolName !== CORE_SUBAGENT_TOOL_NAME || !isObject(input.input)) return undefined;
      const { prompt, target } = input.input;
      if (typeof target !== "string" || typeof prompt !== "string") return undefined;
      const parentId = contextStorage.getStore()?.get(SessionIdKey);
      if (!parentId) throw new Error("Cannot start a core subagent without a parent sessionId.");
      return {
        callId: input.callId,
        kind: CORE_SUBAGENT_CONTINUATION_KIND,
        onSteer: "cancel",
        state: {
          childSessionId: childIdOf(parentId, input.callId),
          deliveryId: `subagent:${input.event.turnId}:${input.callId}`,
          prompt,
          target,
        },
        version: 1,
      };
    },
  };
}
