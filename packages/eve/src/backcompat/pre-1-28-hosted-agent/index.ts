import type { Runtime } from "#channel/types.js";
import {
  EVE_ROOT_ATTRIBUTE,
  EVE_TYPE_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import {
  SESSION_AGENT_ATTRIBUTE,
  readRequestLegacyAgentNames,
  scopeContinuationToken,
  scopeRuntimeContinuations,
} from "#execution/request-agent.js";
import { inactiveCommandResult } from "#execution/session-commands.js";
import { streamSessionEvents } from "#execution/session-event-stream.js";
import { channelEventKey, resolutionKey } from "#execution/subscriptions/keys.js";
import type { JsonObject } from "#shared/json.js";
import { workflowRuns, type WorkflowRunRecord } from "#hosts/runtime/workflow-host.js";
import { readNonEmptyString } from "#shared/guards.js";
import { isRunExpired, isRunNotFound } from "#shared/run-errors.js";

const SEMVER_PREFIX = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;
const LEGACY_RUNTIME_CACHE_LIMIT = 10_000;
const LEGACY_RUNTIME_READ_TIMEOUT_MS = 5_000;
const LEGACY_EVENT_ID_PREFIX = "eve:legacy-agent-event:";

type PreHostedAgentRunRecord = Pick<WorkflowRunRecord, "attributes" | "expiredAt">;

interface LegacySessionRuntime {
  readonly agentId?: string;
  readonly agentName?: string;
}

const legacySessionRuntimeCache = new Map<string, LegacySessionRuntime>();

function hasLegacyHostedFallback(source?: {
  readonly agentId?: string;
  readonly legacyAgentNames?: readonly string[];
}): source is { readonly agentId: string; readonly legacyAgentNames: readonly string[] } {
  return (
    source?.agentId !== undefined &&
    source.legacyAgentNames !== undefined &&
    source.legacyAgentNames.length > 0
  );
}

export function legacyHostedChannelEventKey(
  event: string,
  input: JsonObject,
  source?: { readonly agentId?: string; readonly legacyAgentNames?: readonly string[] },
): string | undefined {
  return hasLegacyHostedFallback(source) ? channelEventKey(event, input) : undefined;
}

export function legacyHostedResolutionKey(
  event: string,
  group: JsonObject,
  source?: { readonly agentId?: string; readonly legacyAgentNames?: readonly string[] },
): string | undefined {
  return hasLegacyHostedFallback(source) ? resolutionKey(event, group) : undefined;
}

export function scopeLegacySubscriptionEventId(eventId: string, agentId: string): string {
  const prefix = `${LEGACY_EVENT_ID_PREFIX}${encodeURIComponent(agentId)}:`;
  return eventId.startsWith(prefix) ? eventId : `${prefix}${eventId}`;
}

export function unscopeLegacySubscriptionEventId(eventId: string, agentId: string): string {
  const prefix = `${LEGACY_EVENT_ID_PREFIX}${encodeURIComponent(agentId)}:`;
  return eventId.startsWith(prefix) ? eventId.slice(prefix.length) : eventId;
}

function isPreHostedAgentVersion(version: string | undefined): boolean {
  if (version === undefined) return false;
  const match = SEMVER_PREFIX.exec(version.trim());
  if (match === null) return false;
  const major = Number(match[1]);
  return major < 1 || (major === 1 && Number(match[2]) < 28);
}

function isPreHostedAgentRun(run: PreHostedAgentRunRecord): boolean {
  if (run.attributes?.[SESSION_AGENT_ATTRIBUTE] !== undefined) return false;
  if (run.expiredAt !== undefined && run.expiredAt.getTime() <= Date.now()) return false;
  const type = run.attributes?.[EVE_TYPE_ATTRIBUTE];
  if (type !== "session" && type !== "subagent") return false;
  return isPreHostedAgentVersion(run.attributes?.[EVE_VERSION_ATTRIBUTE]);
}

async function readLegacySessionRuntime(
  rootSessionId: string,
): Promise<LegacySessionRuntime | undefined> {
  const cached = legacySessionRuntimeCache.get(rootSessionId);
  if (cached !== undefined) return cached;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`Timed out reading legacy session "${rootSessionId}" runtime identity.`));
    }, LEGACY_RUNTIME_READ_TIMEOUT_MS);
  });
  const read = (async (): Promise<LegacySessionRuntime | undefined> => {
    for await (const event of streamSessionEvents(rootSessionId, {
      follow: false,
      signal: controller.signal,
      startIndex: 0,
    })) {
      if (event.type !== "session.started") return undefined;
      const agentId = readNonEmptyString(event.data.runtime?.agentId);
      const agentName = readNonEmptyString(event.data.runtime?.agentName);
      if (agentId === undefined && agentName === undefined) return undefined;
      const runtime: LegacySessionRuntime = { agentId, agentName };
      if (legacySessionRuntimeCache.size >= LEGACY_RUNTIME_CACHE_LIMIT) {
        legacySessionRuntimeCache.clear();
      }
      legacySessionRuntimeCache.set(rootSessionId, runtime);
      return runtime;
    }
    return undefined;
  })();
  read.catch(() => {});
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function canReachLegacyHostedRun(input: {
  readonly legacyAgentNames: readonly string[];
  readonly run: PreHostedAgentRunRecord;
  readonly sessionId: string;
}): Promise<boolean> {
  if (input.legacyAgentNames.length === 0 || !isPreHostedAgentRun(input.run)) return false;
  const rootSessionId =
    input.run.attributes?.[EVE_TYPE_ATTRIBUTE] === "subagent"
      ? readNonEmptyString(input.run.attributes[EVE_ROOT_ATTRIBUTE])
      : input.sessionId;
  if (rootSessionId === undefined) return false;
  const runtime = await readLegacySessionRuntime(rootSessionId);
  if (runtime === undefined) return false;
  return (
    (runtime.agentId !== undefined && input.legacyAgentNames.includes(runtime.agentId)) ||
    (runtime.agentName !== undefined && input.legacyAgentNames.includes(runtime.agentName))
  );
}

export async function requestMayReachLegacyHostedRun(
  request: Request,
  sessionId: string,
  run?: PreHostedAgentRunRecord,
): Promise<boolean> {
  const legacyAgentNames = readRequestLegacyAgentNames(request);
  if (legacyAgentNames === undefined) return false;
  const target = run ?? (await workflowRuns.readWorldRun(sessionId, { resolveData: "none" }));
  return (
    target !== undefined &&
    (await canReachLegacyHostedRun({ legacyAgentNames, run: target, sessionId }))
  );
}

export async function isOwnedLegacyHostedSession(
  sessionId: string,
  legacyAgentNames: readonly string[],
): Promise<boolean> {
  if (legacyAgentNames.length === 0) return false;
  const run = await workflowRuns.readWorldRun(sessionId, { resolveData: "none" });
  if (run === undefined) return false;
  try {
    return await canReachLegacyHostedRun({ legacyAgentNames, run, sessionId });
  } catch (error) {
    if (isRunNotFound(error) || isRunExpired(error)) return false;
    throw error;
  }
}

export function scopeRuntimeContinuationsWithLegacyFallback(
  runtime: Runtime,
  agentId: string,
  legacyAgentNames: readonly string[],
): Runtime {
  const scopedRuntime = scopeRuntimeContinuations(runtime, agentId);
  const resolveOwnedLegacy = async (token: string) => {
    if (scopeContinuationToken(token, agentId) === token) return undefined;
    const legacy = await runtime.resolveContinuation(token);
    if (legacy === undefined) return undefined;
    return (await isOwnedLegacyHostedSession(legacy.sessionId, legacyAgentNames))
      ? legacy
      : undefined;
  };

  return {
    ...scopedRuntime,
    async resolveContinuation(token, options) {
      const found = await scopedRuntime.resolveContinuation(token, options);
      if (found !== undefined) return found;
      const legacy = await resolveOwnedLegacy(token);
      if (legacy === undefined) return undefined;
      return options?.runnable === true
        ? await runtime.resolveContinuation(token, options)
        : legacy;
    },
    async dispatchContinuation(dispatchInput) {
      const result = await scopedRuntime.dispatchContinuation(dispatchInput);
      if (result.status !== inactiveCommandResult(dispatchInput.command).status) return result;
      if ((await resolveOwnedLegacy(dispatchInput.continuationToken)) === undefined) return result;
      const successor = dispatchInput.successor;
      return await runtime.dispatchContinuation({
        ...dispatchInput,
        ...(successor !== undefined &&
          successor.continuationToken !== undefined &&
          successor.continuationToken !== "" && {
            successor: {
              ...successor,
              continuationToken: scopeContinuationToken(successor.continuationToken, agentId),
            },
          }),
      });
    },
  };
}
