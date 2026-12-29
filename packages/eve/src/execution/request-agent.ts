import { isPre128Version, ownsLegacySession } from "#backcompat/pre-1-28/owner.js";
import type { RunInput, Runtime } from "#channel/types.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";

export const SESSION_AGENT_ATTRIBUTE = "$eve.session_agent";

const requestAgents = new WeakMap<Request, string | undefined>();

export function deriveHostedAgentId(input: {
  readonly agentName: string;
  readonly publicRoutePrefix?: string;
  readonly workspaceMember?: boolean;
}): string | undefined {
  const rawPrefix = input.publicRoutePrefix?.trim();
  if (rawPrefix !== undefined && rawPrefix.length > 0) {
    const normalized = `/${rawPrefix.replace(/^\/+|\/+$/g, "")}`;
    if (normalized !== "/" && normalized !== "/eve") return `route:${normalized}`;
  }
  if (input.workspaceMember === true) {
    const agentName = input.agentName.trim();
    if (agentName.length > 0) return `workspace:${agentName}`;
  }
  return undefined;
}

export function servedAgentId(source: RuntimeCompiledArtifactsSource): string {
  if (source.agentId !== undefined) return source.agentId;
  if (source.kind === "memory") return `memory:${source.id}`;
  if (source.kind !== "disk") return "bundled";
  return source.materializationRef === undefined
    ? `disk:${source.appRoot}`
    : `ref:${source.materializationRef}`;
}

export function bindRequestToAgent(request: Request, servedAgent: string | undefined): void {
  requestAgents.set(request, servedAgent);
}

export function isRequestBoundToAgent(request: Request): boolean {
  return requestAgents.has(request);
}

export function requestMayReachSessionAgent(
  request: Request,
  sessionAgent: string | undefined,
  session?: { readonly sessionId: string; readonly version: string | undefined },
): boolean {
  if (!isRequestBoundToAgent(request)) return true;
  const agent = requestAgents.get(request);
  if (agent === sessionAgent) return true;
  return (
    sessionAgent === undefined &&
    session !== undefined &&
    isPre128Version(session.version) &&
    ownsLegacySession(agent, session.sessionId)
  );
}

export function scopeContinuationToken(token: string, servedAgent: string): string {
  const separatorIndex = token.indexOf(":");
  const tag = `@${encodeURIComponent(servedAgent)}`;
  const namespace = separatorIndex < 0 ? token : token.slice(0, separatorIndex);
  if (namespace.endsWith(tag)) return token;
  return `${namespace}${tag}${separatorIndex < 0 ? "" : token.slice(separatorIndex)}`;
}

export function unscopeContinuationToken(token: string, servedAgent: string): string {
  const separatorIndex = token.indexOf(":");
  const tag = `@${encodeURIComponent(servedAgent)}`;
  const namespace = separatorIndex < 0 ? token : token.slice(0, separatorIndex);
  if (!namespace.endsWith(tag)) return token;
  return `${namespace.slice(0, -tag.length)}${separatorIndex < 0 ? "" : token.slice(separatorIndex)}`;
}

export function scopeRuntimeContinuations(runtime: Runtime, servedAgent: string): Runtime {
  const scope = (token: string) => scopeContinuationToken(token, servedAgent);
  const scopeRun = (input: RunInput): RunInput =>
    input.continuationToken === undefined || input.continuationToken === ""
      ? input
      : { ...input, continuationToken: scope(input.continuationToken) };
  return {
    ...runtime,
    createSession: (input) => runtime.createSession(scopeRun(input)),
    dispatchContinuation: (input) =>
      runtime.dispatchContinuation({
        ...input,
        continuationToken: scope(input.continuationToken),
        ...(input.successor !== undefined && { successor: scopeRun(input.successor) }),
      }),
    resolveContinuation: (token, options) => runtime.resolveContinuation(scope(token), options),
  };
}
