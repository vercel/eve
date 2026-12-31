import {
  EVE_ROOT_ATTRIBUTE,
  EVE_TYPE_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { SESSION_AGENT_ATTRIBUTE, readRequestLegacyAgentNames } from "#execution/request-agent.js";
import { streamSessionEvents } from "#execution/session-event-stream.js";
import type { WorkflowRunRecord } from "#hosts/runtime/workflow-run-reader.js";
import { readNonEmptyString } from "#shared/guards.js";

const SEMVER_PREFIX = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;
const LEGACY_RUNTIME_CACHE_LIMIT = 10_000;
const LEGACY_RUNTIME_READ_TIMEOUT_MS = 5_000;

export type PreHostedAgentRunRecord = Pick<WorkflowRunRecord, "attributes" | "expiredAt">;

interface LegacySessionRuntime {
  readonly agentId?: string;
  readonly agentName?: string;
}

const legacySessionRuntimeCache = new Map<string, LegacySessionRuntime>();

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
  const recorded = runtime?.agentId ?? runtime?.agentName;
  return recorded !== undefined && input.legacyAgentNames.includes(recorded);
}

export async function requestMayReachLoadedLegacyHostedRun(
  request: Request,
  sessionId: string,
  run: PreHostedAgentRunRecord,
): Promise<boolean> {
  const legacyAgentNames = readRequestLegacyAgentNames(request);
  if (legacyAgentNames === undefined) return false;
  return await canReachLegacyHostedRun({ legacyAgentNames, run, sessionId });
}
