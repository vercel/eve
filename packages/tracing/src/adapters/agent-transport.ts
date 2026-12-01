import { currentAgentHandoff, withAgentHandoff, type AgentHandoff } from "../core/delegation.js";
import { telemetryByteLength } from "./serialization.js";

const HANDOFF_BYTES = 8192;
const HEADER = "x-agent-tracing";

const isHexId = (value: unknown, length: number): boolean =>
  typeof value === "string" &&
  value.length === length &&
  /^[a-f0-9]+$/u.test(value) &&
  !/^0+$/u.test(value);

function agentTraceFetch(fetcher: typeof fetch): typeof fetch {
  return (request, init) => {
    const handoff = currentAgentHandoff();
    if (handoff === undefined) return fetcher(request, init);
    const encoded = JSON.stringify(handoff);
    if (telemetryByteLength(encoded) > HANDOFF_BYTES) return fetcher(request, init);
    const headers = new Headers(
      init?.headers ?? (request instanceof Request ? request.headers : undefined),
    );
    headers.set(HEADER, encoded);
    return fetcher(request, { ...init, headers, redirect: "error" });
  };
}

function decodeHandoff(
  encoded: string | null,
  trusted: (handoff: AgentHandoff) => boolean,
): AgentHandoff | undefined {
  if (
    encoded === null ||
    encoded.length > HANDOFF_BYTES ||
    telemetryByteLength(encoded) > HANDOFF_BYTES
  )
    return undefined;
  try {
    const h = JSON.parse(encoded) as AgentHandoff;
    if (
      h === null ||
      typeof h !== "object" ||
      ![h.conversationId, h.parentRunId, h.parentCallId, h.agentName].every(
        (v) => typeof v === "string" && v.length > 0 && v.length <= 1024,
      ) ||
      !isHexId(h.caller.traceId, 32) ||
      !isHexId(h.caller.spanId, 16) ||
      (h.caller.traceFlags !== 0 && h.caller.traceFlags !== 1) ||
      (h.caller.tracestate !== undefined &&
        (typeof h.caller.tracestate !== "string" || h.caller.tracestate.length > 512)) ||
      ![h.capture.emit, h.capture.recordInputs, h.capture.recordOutputs].every(
        (v) => typeof v === "boolean",
      ) ||
      !trusted(h)
    )
      return undefined;
    const emit = h.capture.emit && h.caller.traceFlags === 1;
    return {
      ...h,
      remote: true,
      capture: {
        emit,
        recordInputs: emit && h.capture.recordInputs,
        recordOutputs: emit && h.capture.recordOutputs,
      },
    };
  } catch {
    return undefined;
  }
}

/** Host boundary for durable dispatch and authenticated remote transport. */
export function createAgentDelegationTransport(
  fetcher: typeof fetch = (request, init) => globalThis.fetch(request, init),
) {
  return {
    fetch: agentTraceFetch(fetcher),
    transport: (custom: typeof fetch) => agentTraceFetch(custom),
    receive<T>(
      headers: Headers,
      trusted: (handoff: AgentHandoff) => boolean,
      execute: (handoff?: AgentHandoff) => T,
    ): T {
      const accepted = decodeHandoff(headers.get(HEADER), trusted);
      return accepted === undefined
        ? execute()
        : withAgentHandoff(accepted, () => execute(accepted));
    },
    resume: <T>(stored: AgentHandoff, execute: (handoff: AgentHandoff) => T): T =>
      withAgentHandoff(stored, () => execute(stored)),
  };
}
