import type { RunInput, Runtime } from "#channel/types.js";
import {
  EVE_ROOT_ATTRIBUTE,
  EVE_TYPE_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import {
  SESSION_AGENT_ATTRIBUTE,
  scopeContinuationToken,
  scopeRuntimeContinuations,
} from "#execution/request-agent.js";
import { streamSessionEvents } from "#execution/session-event-stream.js";
import { workflowRuns } from "#hosts/runtime/workflow-host.js";

const FIRST_HOSTED_AGENT_VERSION: readonly [number, number, number] = [1, 28, 0];
const SEMVER_PREFIX = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;
const LEGACY_RUNTIME_CACHE_LIMIT = 10_000;
const LEGACY_RUNTIME_READ_TIMEOUT_MS = 1_500;

export interface PreHostedAgentRunRecord {
  readonly attributes?: Readonly<Record<string, string | undefined>>;
  readonly expiredAt?: Date;
}

interface LegacySessionRuntime {
  readonly known: boolean;
  readonly agentId?: string;
  readonly agentName?: string;
}

const legacySessionRuntimeCache = new Map<string, LegacySessionRuntime>();

export function isPreHostedAgentVersion(version: string | undefined): boolean {
  if (version === undefined) return false;
  const match = SEMVER_PREFIX.exec(version.trim());
  if (match === null) return false;
  const parsed: readonly [number, number, number] = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
  ];
  if (parsed[0] !== FIRST_HOSTED_AGENT_VERSION[0]) {
    return parsed[0] < FIRST_HOSTED_AGENT_VERSION[0];
  }
  if (parsed[1] !== FIRST_HOSTED_AGENT_VERSION[1]) {
    return parsed[1] < FIRST_HOSTED_AGENT_VERSION[1];
  }
  return parsed[2] < FIRST_HOSTED_AGENT_VERSION[2];
}

export function isPreHostedAgentRun(run: PreHostedAgentRunRecord): boolean {
  if (run.attributes?.[SESSION_AGENT_ATTRIBUTE] !== undefined) return false;
  if (run.expiredAt !== undefined && run.expiredAt.getTime() <= Date.now()) return false;
  const type = run.attributes?.[EVE_TYPE_ATTRIBUTE];
  if (type !== "session" && type !== "subagent") return false;
  return isPreHostedAgentVersion(run.attributes?.[EVE_VERSION_ATTRIBUTE]);
}

function legacySessionOwnerRootId(
  sessionId: string,
  attributes: Readonly<Record<string, string | undefined>> | undefined,
): string | undefined {
  if (attributes?.[EVE_TYPE_ATTRIBUTE] === "subagent") {
    const root = attributes[EVE_ROOT_ATTRIBUTE];
    return typeof root === "string" && root.length > 0 ? root : undefined;
  }
  return sessionId;
}

async function readLegacySessionRuntime(rootSessionId: string): Promise<LegacySessionRuntime> {
  const cached = legacySessionRuntimeCache.get(rootSessionId);
  if (cached !== undefined) return cached;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LEGACY_RUNTIME_READ_TIMEOUT_MS);
  try {
    for await (const event of streamSessionEvents(rootSessionId, {
      follow: false,
      signal: controller.signal,
      startIndex: 0,
    })) {
      if (event.type !== "session.started") break;
      const runtime = event.data.runtime;
      const agentId =
        typeof runtime?.agentId === "string" && runtime.agentId.length > 0
          ? runtime.agentId
          : undefined;
      const agentName =
        typeof runtime?.agentName === "string" && runtime.agentName.length > 0
          ? runtime.agentName
          : undefined;
      if (agentId === undefined && agentName === undefined) return { known: false };
      const result: LegacySessionRuntime = { known: true, agentId, agentName };
      if (legacySessionRuntimeCache.size >= LEGACY_RUNTIME_CACHE_LIMIT) {
        legacySessionRuntimeCache.clear();
      }
      legacySessionRuntimeCache.set(rootSessionId, result);
      return result;
    }
    return { known: false };
  } catch {
    return { known: false };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function matchesLegacyAgentNames(
  runtime: LegacySessionRuntime,
  legacyAgentNames: readonly string[] | undefined,
): boolean {
  if (legacyAgentNames === undefined || legacyAgentNames.length === 0) return true;
  if (!runtime.known) return true;
  return (
    (runtime.agentId !== undefined && legacyAgentNames.includes(runtime.agentId)) ||
    (runtime.agentName !== undefined && legacyAgentNames.includes(runtime.agentName))
  );
}

export async function canReachLegacyHostedRun(input: {
  readonly legacyAgentNames?: readonly string[];
  readonly run: PreHostedAgentRunRecord;
  readonly sessionId: string;
}): Promise<boolean> {
  if (!isPreHostedAgentRun(input.run)) return false;
  if (input.legacyAgentNames === undefined || input.legacyAgentNames.length === 0) return true;
  const rootSessionId = legacySessionOwnerRootId(input.sessionId, input.run.attributes);
  if (rootSessionId === undefined) return true;
  const runtime = await readLegacySessionRuntime(rootSessionId);
  return matchesLegacyAgentNames(runtime, input.legacyAgentNames);
}

export async function isOwnedLegacyHostedSession(
  sessionId: string,
  legacyAgentNames?: readonly string[],
): Promise<boolean> {
  const run = await workflowRuns.readWorldRun(sessionId, { resolveData: "none" });
  if (run === undefined) return false;
  return await canReachLegacyHostedRun({ legacyAgentNames, run, sessionId });
}

export function scopeRuntimeContinuationsWithLegacyFallback(
  runtime: Runtime,
  input: {
    readonly agentId: string;
    readonly legacyAgentNames?: readonly string[];
  },
): Runtime {
  const scopedRuntime = scopeRuntimeContinuations(runtime, input.agentId);
  const scope = (token: string) => scopeContinuationToken(token, input.agentId);
  const scopeRun = (runInput: RunInput): RunInput =>
    runInput.continuationToken === undefined || runInput.continuationToken === ""
      ? runInput
      : { ...runInput, continuationToken: scope(runInput.continuationToken) };

  return {
    ...scopedRuntime,
    async resolveContinuation(token, options) {
      const scoped = scope(token);
      const found = await runtime.resolveContinuation(scoped, options);
      if (found !== undefined || scoped === token) return found;
      const legacy = await runtime.resolveContinuation(token);
      if (legacy === undefined) return undefined;
      if (!(await isOwnedLegacyHostedSession(legacy.sessionId, input.legacyAgentNames))) {
        return undefined;
      }
      return options?.runnable === true
        ? await runtime.resolveContinuation(token, options)
        : legacy;
    },
    async dispatchContinuation(dispatchInput) {
      const scoped = scope(dispatchInput.continuationToken);
      const scopedSuccessor =
        dispatchInput.successor === undefined ? undefined : scopeRun(dispatchInput.successor);
      const result = await runtime.dispatchContinuation({
        ...dispatchInput,
        continuationToken: scoped,
        ...(scopedSuccessor !== undefined && { successor: scopedSuccessor }),
      });
      if (result.status !== "session_not_active" || scoped === dispatchInput.continuationToken) {
        return result;
      }
      const legacy = await runtime.resolveContinuation(dispatchInput.continuationToken);
      if (legacy === undefined) return result;
      if (!(await isOwnedLegacyHostedSession(legacy.sessionId, input.legacyAgentNames))) {
        return result;
      }
      return await runtime.dispatchContinuation({
        ...dispatchInput,
        continuationToken: dispatchInput.continuationToken,
        ...(scopedSuccessor !== undefined && { successor: scopedSuccessor }),
      });
    },
  };
}
