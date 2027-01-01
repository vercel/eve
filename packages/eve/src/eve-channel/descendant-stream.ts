import { internalSession, type Session } from "#channel/session.js";
import { v26ChildStarted } from "#backcompat/v26/history.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { eventsOfLine } from "#protocol/session-lines.js";
import {
  createEveDescendantStreamRoutePath,
  createEveSessionStreamRoutePath,
} from "#protocol/routes.js";
import {
  DESCENDANT_MAX_DEPTH,
  EVE_OBSERVATION_KEY_HEADER,
  localObservationKey,
  type DescendantHop,
} from "#protocol/descendant-observation.js";
import { createSessionStreamResponse } from "#eve-channel/request.js";
import { findRemoteAgentBinding, type RemoteAgentBinding } from "#eve-channel/support.js";
import { proxyStreamResponse } from "#eve-channel/stream-headers.js";
import { createRemoteAgentRouteUrl } from "#subagents/remote-route-url.js";
import {
  assertRemoteAgentUrl,
  isPrivateAuthoredRemoteStreamHeaders,
  remoteAgentAllowsLoopback,
} from "#subagents/dynamic-remote-agent-config.js";
import { streamPublicDestination } from "#execution/public-destination.js";
import { waitWithSignal } from "#shared/wait-with-signal.js";
import { isObject } from "#shared/guards.js";
import { isRunExpired } from "#shared/run-errors.js";

export async function descendantStreamResponse(input: {
  readonly request: Request;
  readonly root: Session;
  readonly attachSession: (id: string) => Session;
  readonly resolveHeaders?: (binding: RemoteAgentBinding) => Promise<Record<string, string>>;
}): Promise<Response> {
  const url = new URL(input.request.url);
  const raw = url.searchParams.get("children");
  let children: DescendantHop[];
  try {
    if (raw === null || raw.length > 4096) throw new Error();
    const parsed = parseDescendantPath(JSON.parse(raw));
    if (parsed === undefined) throw new Error();
    children = parsed;
  } catch {
    return Response.json({ error: "Invalid descendant path.", ok: false }, { status: 400 });
  }
  const deadline = new AbortController();
  const timeout = setTimeout(
    () => deadline.abort(new DOMException("Reader resolution timed out.", "AbortError")),
    10_000,
  );
  const signal = AbortSignal.any([input.request.signal, deadline.signal]);
  let parent = input.root;
  const ancestry = new Set([parent.id]);
  try {
    for (const [index, hop] of children.entries()) {
      const childId = hop.sessionId;
      const opened = await recordedChild(parent, hop, signal);
      if (opened === undefined) return unavailable();
      const remaining = children.slice(index + 1);
      if (opened.stream === createEveSessionStreamRoutePath(childId)) {
        if (ancestry.has(childId)) return unavailable("cycle", 422);
        ancestry.add(childId);
        parent = input.attachSession(childId);
        if (remaining.length !== 0) continue;
        const response = await resolvedResponse(
          createSessionStreamResponse(input.request, parent),
          signal,
        );
        response.headers.set(EVE_OBSERVATION_KEY_HEADER, localObservationKey(childId));
        return response;
      }
      const binding = await waitWithSignal(
        findRemoteAgentBinding({
          parent: internalSession(parent),
          callId: opened.callId ?? "",
          childSessionId: childId,
          childStreamPath: opened.stream,
        }),
        signal,
      );
      if (
        binding === undefined ||
        binding.earlierProtocol !== undefined ||
        input.resolveHeaders === undefined
      )
        return unavailable("unsupported", 422);
      const route =
        remaining.length === 0
          ? createEveSessionStreamRoutePath(childId)
          : createEveDescendantStreamRoutePath(childId);
      const upstreamUrl = new URL(createRemoteAgentRouteUrl(binding.url, route));
      for (const name of ["startIndex", "includeTailIndex", "follow"]) {
        const value = url.searchParams.get(name);
        if (value !== null) upstreamUrl.searchParams.set(name, value);
      }
      if (remaining.length !== 0)
        upstreamUrl.searchParams.set("children", JSON.stringify(remaining));
      assertRemoteAgentUrl(upstreamUrl.href, binding.name, {
        allowPrivateNetworks: binding.resolverId !== undefined,
      });
      const headers = await waitWithSignal(input.resolveHeaders(binding), signal);
      const allowPrivateNetworks = isPrivateAuthoredRemoteStreamHeaders(headers);
      assertRemoteAgentUrl(upstreamUrl.href, binding.name, { allowPrivateNetworks });
      const upstream = await resolvedResponse(
        streamPublicDestination(
          upstreamUrl,
          {
            allowLoopback: remoteAgentAllowsLoopback(),
            allowPrivateNetworks,
          },
          {
            headers,
            redirect: "manual",
            signal,
          },
        ),
        signal,
      );
      if (upstream.status >= 300 && upstream.status < 400) {
        void upstream.body?.cancel().catch(() => {});
        return unavailable("unsupported", 422);
      }
      const response = proxyStreamResponse(upstream);
      if (response.ok) {
        const key =
          remaining.length === 0
            ? localObservationKey(childId)
            : upstream.headers.get(EVE_OBSERVATION_KEY_HEADER);
        if (key === null || key.length > 8192) {
          void upstream.body?.cancel().catch(() => {});
          return unavailable("unsupported", 422);
        }
        response.headers.set(
          EVE_OBSERVATION_KEY_HEADER,
          JSON.stringify(["remote", parent.id, childId, key]),
        );
      }
      return response;
    }
  } catch (error) {
    if (isRunExpired(error)) return unavailable("session_expired", 410);
    return unavailable();
  } finally {
    clearTimeout(timeout);
  }
  return unavailable();
}

function parseDescendantPath(value: unknown): DescendantHop[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > DESCENDANT_MAX_DEPTH)
    return undefined;
  const hops: readonly unknown[] = value;
  const path: DescendantHop[] = [];
  for (const hop of hops) {
    if (
      !isObject(hop) ||
      typeof hop.sessionId !== "string" ||
      hop.sessionId.length === 0 ||
      hop.sessionId.length > 256 ||
      typeof hop.position !== "number" ||
      !Number.isSafeInteger(hop.position) ||
      hop.position < 0
    )
      return undefined;
    path.push({ sessionId: hop.sessionId, position: hop.position });
  }
  return path;
}

async function resolvedResponse(
  pending: Promise<Response>,
  signal: AbortSignal,
): Promise<Response> {
  void pending.then(
    (response) => {
      if (signal.aborted) void response.body?.cancel().catch(() => {});
    },
    () => {},
  );
  return await waitWithSignal(pending, signal);
}

export function unavailable(code = "descendant_unavailable", status = 404): Response {
  return Response.json(
    { ok: false, code, error: "Descendant history is unavailable." },
    { status },
  );
}

async function recordedChild(
  parent: Session,
  hop: DescendantHop,
  signal: AbortSignal,
): Promise<{ readonly callId?: string; readonly stream: string } | undefined> {
  signal.throwIfAborted();
  const lines = (
    await waitWithSignal(
      internalSession(parent).getLineStream({ follow: false, startIndex: hop.position }),
      signal,
    )
  ).getReader();
  try {
    const next = await waitWithSignal(lines.read(), signal);
    if (next.done) return undefined;
    const record: unknown = next.value;
    if (!isStoredLine(record)) {
      const started = v26ChildStarted(record);
      return started?.sessionId === hop.sessionId ? started : undefined;
    }
    for (const event of eventsOfLine(record, hop.position, "")) {
      if (event.type === "child.opened" && event.data.sessionId === hop.sessionId)
        return {
          ...("callId" in event.data.owner && { callId: event.data.owner.callId }),
          stream: event.data.stream,
        };
    }
    return undefined;
  } finally {
    void lines.cancel().catch(() => {});
  }
}
