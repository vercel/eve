import { readFileData } from "#attachments/data.js";
import { seedChannelState, type ChannelAdapter } from "#channel/adapter.js";
import { createChannelOperations } from "#channel/channel-operations.js";
import { createCrossChannelToFn, type CrossChannelTarget } from "#channel/cross-channel-receive.js";
import type { CompiledChannel } from "#channel/compiled-channel.js";
import { applyChannelCors, buildChannelCorsHeaders } from "#channel/cors.js";
import { attachCommandDelivery } from "#channel/delivery.js";
import type { Runtime } from "#channel/types.js";
import { createCompiledChannelRoutePlan } from "#compiler/channel-route-plan.js";
import type { ChannelRouteDescriptor } from "#shared/host-metadata.js";
import {
  isHttpRouteDefinition,
  type HttpRouteDefinition,
  type RouteHandlerArgs,
} from "#channel/routes.js";
import { createAttachSessionFn } from "#channel/session.js";
import {
  isUploadsDisabled,
  uploadPolicyRejectionNote,
  type UploadPolicy,
} from "#channel/upload-policy.js";
import { createLogger, logError } from "#context/logging.js";
import { sessionCommandErrorResponse } from "#eve-channel/support.js";
import type { ChannelBindingRecord } from "#hosts/fenced/session-record.js";
import { verifyMediaType } from "#shared/attachments/media-metadata.js";
import type { Delivery } from "#shared/delivery.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionHistoryMessage } from "#channel/send-input.js";
import type { MessageContent, MessagePart } from "#shared/message-content.js";
import { sha256HexAsync } from "#shared/sha256.js";
import {
  assertChannelMetaBounds,
  createEmbeddedChannelRuntime,
  diffChannelStatePatch,
  prepareAdapterDelivery,
  toReadable,
} from "./channel-dispatch.js";
import type { FetchHandler, FetchHandlerContext } from "./fetch-handler.js";
import { getRuntimeBackend } from "./internal.js";
import type { EveRuntime } from "./types.js";

export type { RuntimeChannelInput as ChannelHandlerInput } from "./types.js";

/** Options accepted by {@link createChannelHandler}. */
export interface ChannelHandlerOptions {
  /** Mount prefix to strip before matching channel routes, such as `/api/slack`. */
  readonly basePath?: string;
  /** Require an exact path match against the channel's declared routes instead of falling back to a single matching method route. */
  readonly strictPath?: boolean;
  /** Optional fallback `waitUntil` scheduler used when no per-request `ctx.waitUntil` is provided. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

const channelRouteLog = createLogger("runtime.channel-route");
const MAX_CONTINUATION_CACHE = 2048;
const MAX_CONTINUATION_GENERATIONS = 1000;

function trimSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function normalizePath(pathname: string, basePath?: string): string | undefined {
  let effective = pathname;
  if (basePath) {
    const base = basePath.replace(/\/+$/, "");
    if (effective === base) effective = "/";
    else if (effective.startsWith(`${base}/`)) effective = effective.slice(base.length);
    else return undefined;
  }
  effective = trimSlash(effective);
  return effective.startsWith("/") ? effective : `/${effective}`;
}

function decodeParam(raw: string): string {
  const s1 = "\u0000SLASH\u0000";
  const s2 = "\u0000BSLASH\u0000";
  try {
    return decodeURIComponent(raw.replace(/%2f/gi, s1).replace(/%5c/gi, s2))
      .replaceAll(s1, "%2F")
      .replaceAll(s2, "%5C");
  } catch {
    return raw;
  }
}

function matchPathPattern(pattern: string, pathname: string): Record<string, string> | undefined {
  const normPattern = trimSlash(pattern);
  const normPath = trimSlash(pathname);
  if (normPattern === normPath) return {};
  const pSegs = normPattern.split("/").filter(Boolean);
  const aSegs = normPath.split("/").filter(Boolean);
  const params: Record<string, string> = {};
  for (let i = 0; i < pSegs.length; i += 1) {
    const seg = pSegs[i]!;
    if (seg === "*" || seg === "**" || seg.startsWith(":...")) {
      if (seg.startsWith(":...")) params[seg.slice(4)] = aSegs.slice(i).join("/");
      return params;
    }
    if (i >= aSegs.length) return undefined;
    if (seg.startsWith(":")) params[seg.slice(1)] = decodeParam(aSegs[i]!);
    else if (seg !== aSegs[i]) return undefined;
  }
  return pSegs.length === aSegs.length ? params : undefined;
}

function selectRoute(
  routes: readonly HttpRouteDefinition<any>[],
  method: string,
  pathname: string,
  strictPath: boolean,
):
  | {
      readonly kind: "match";
      readonly params: Record<string, string>;
      readonly route: HttpRouteDefinition<any>;
    }
  | { readonly allowed: readonly string[]; readonly kind: "method-not-allowed" }
  | { readonly kind: "not-found" } {
  const pathMatchedMethods: string[] = [];
  for (const route of routes) {
    const params = matchPathPattern(route.path, pathname);
    if (params === undefined) continue;
    const routeMethod = route.method.toUpperCase();
    if (routeMethod === method) return { kind: "match", params, route };
    pathMatchedMethods.push(routeMethod);
  }
  if (pathMatchedMethods.length > 0) {
    return { allowed: [...new Set(pathMatchedMethods)], kind: "method-not-allowed" };
  }
  if (!strictPath) {
    const byMethod = routes.filter((r) => r.method.toUpperCase() === method);
    if (byMethod.length === 1) return { kind: "match", params: {}, route: byMethod[0]! };
    if (new Set(routes.map((r) => r.path)).size === 1) {
      return {
        allowed: [...new Set(routes.map((r) => r.method.toUpperCase()))],
        kind: "method-not-allowed",
      };
    }
  }
  return { kind: "not-found" };
}

function createIgnoredDelivery(sessionId: string, deliveryId: string): Delivery {
  return {
    deliveryId,
    sessionId,
    result: async () => ({
      data: undefined,
      deliveryId,
      interactions: [],
      outcome: "ignored",
      reply: undefined,
      sessionEnded: false,
      sessionId,
      status: "completed",
    }),
    stream: () => ({ async *[Symbol.asyncIterator]() {} }),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function sanitizePartByUploadPolicy(part: MessagePart, policy: UploadPolicy): MessagePart {
  if (part.type !== "file") return part;
  if (isUploadsDisabled(policy)) return uploadPolicyRejectionNote(part, "disabled")!;
  const data = readFileData(part.data);
  const bytes = data.kind === "bytes" ? data.bytes : undefined;
  const mediaType = bytes
    ? verifyMediaType(bytes, part.mediaType ?? "application/octet-stream")
    : part.mediaType;
  return uploadPolicyRejectionNote(part, policy, mediaType, bytes?.byteLength) ?? part;
}

function sanitizeMessageByUploadPolicy(
  message: MessageContent | undefined,
  policy: UploadPolicy | undefined,
): MessageContent | undefined {
  if (message === undefined || typeof message === "string" || policy === undefined) return message;
  return message.map((part) => sanitizePartByUploadPolicy(part, policy));
}

function sanitizeHistoryByUploadPolicy(
  history: readonly SessionHistoryMessage[],
  policy: UploadPolicy | undefined,
): readonly SessionHistoryMessage[] {
  if (policy === undefined) return history;
  return history.map((entry) => {
    if (entry.role !== "user" || entry.parts === undefined) return entry;
    return { ...entry, parts: entry.parts.map((part) => sanitizePartByUploadPolicy(part, policy)) };
  });
}

function createSingleChannelRuntime(input: {
  readonly backend: ReturnType<typeof getRuntimeBackend>;
  readonly channelName: string;
  readonly compiled: CompiledChannel<any, any, any>;
  readonly continuationGenerations: Map<string, number>;
  readonly runtime: EveRuntime;
  readonly waitUntil: (promise: Promise<unknown>) => void;
}): Runtime {
  const { backend, channelName, compiled, continuationGenerations, runtime, waitUntil } = input;
  const safeChannelName = channelName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "channel";

  const lookup = async (sessionId: string) => {
    const record = await backend.readRecord(sessionId);
    if (
      record &&
      (record.sessionId !== sessionId ||
        (record.channel && record.channel.channelKey !== channelName))
    ) {
      throw new Error("Channel binding mismatch.");
    }
    return record;
  };

  const locate = async (token: string) => {
    const base = `ch_${safeChannelName}_${(await sha256HexAsync(`${channelName}\0${token}`)).slice(0, 20)}`;
    for (
      let gen = continuationGenerations.get(token) ?? 0;
      gen < MAX_CONTINUATION_GENERATIONS;
      gen++
    ) {
      const sessionId = gen === 0 ? base : `${base}_${gen}`;
      const record = await lookup(sessionId);
      if (record?.linesClosed || record?.channel?.retired) continue;
      continuationGenerations.delete(token);
      continuationGenerations.set(token, gen);
      if (continuationGenerations.size > MAX_CONTINUATION_CACHE) {
        const oldest = continuationGenerations.keys().next().value;
        if (oldest !== undefined) continuationGenerations.delete(oldest);
      }
      return { exists: record !== undefined, sessionId };
    }
    throw new Error("Channel session reset limit exceeded.");
  };

  const resolveActiveSessionId = async (token: string) => {
    const { exists, sessionId } = await locate(token);
    return exists ? sessionId : undefined;
  };

  const runDeliver = async (
    sessionId: string,
    payload: Parameters<NonNullable<ChannelAdapter["deliver"]>>[0],
    adapter: ChannelAdapter,
    opts: {
      readonly auth?: Parameters<typeof backend.deliverStepInput>[1]["auth"];
      readonly continuationToken?: string;
      readonly deliveryId?: string;
      readonly principalPolicy?: Parameters<typeof backend.deliverStepInput>[1]["principalPolicy"];
      readonly turnPolicy?: Parameters<typeof backend.deliverStepInput>[1]["turnPolicy"];
    },
  ): Promise<{ readonly delivery: Delivery; readonly ignored: boolean }> => {
    const effectiveDeliveryId = opts.deliveryId ?? `d_${crypto.randomUUID()}`;
    const baseStatePatch =
      adapter === compiled.adapter
        ? undefined
        : diffChannelStatePatch(asRecord(compiled.adapter.state), asRecord(adapter.state));
    const existingBinding =
      adapter.deliver !== undefined || adapter.fetchFile !== undefined
        ? (await lookup(sessionId))?.channel
        : undefined;
    if (existingBinding !== undefined && existingBinding.channelKey !== channelName) {
      throw new Error("Channel binding mismatch.");
    }
    const { channelMeta, stepInput } = await prepareAdapterDelivery({
      adapter,
      auth: opts.auth,
      baseStatePatch,
      channelKey: channelName,
      continuationToken: opts.continuationToken,
      existingBinding,
      payload,
      sessionId,
      waitUntil,
    });
    if (stepInput === undefined) {
      return { delivery: createIgnoredDelivery(sessionId, effectiveDeliveryId), ignored: true };
    }
    assertChannelMetaBounds(channelMeta!, "delivery metadata");

    const sanitizedMessage = sanitizeMessageByUploadPolicy(stepInput.message, adapter.uploadPolicy);
    const delivery = await backend.deliverStepInput(sessionId, {
      ...(stepInput.answers?.length && { answers: stepInput.answers }),
      auth: opts.auth,
      channelMeta,
      context: stepInput.context,
      deliveryId: effectiveDeliveryId,
      history: sanitizeHistoryByUploadPolicy(
        [...(payload.history ?? []), ...(stepInput.history ?? [])],
        adapter.uploadPolicy,
      ),
      inputText: readInputText(stepInput) ?? readInputText(payload),
      message: sanitizedMessage,
      ...(stepInput.metadata !== undefined && { metadata: stepInput.metadata }),
      outputSchema: stepInput.outputSchema,
      preserveAuthAttributes: adapter.preserveAuthAttributes,
      principalPolicy: opts.principalPolicy,
      turnPolicy: opts.turnPolicy,
      uploadPolicy: adapter.uploadPolicy,
      waitUntil,
    });
    return { delivery, ignored: false };
  };

  return createEmbeddedChannelRuntime(runtime, backend, {
    async createSession(sessionInput) {
      const sessionId =
        sessionInput.continuationToken === undefined
          ? `ch_${safeChannelName}_${crypto.randomUUID()}`
          : (await locate(sessionInput.continuationToken)).sessionId;
      const adapter = sessionInput.adapter ?? compiled.adapter;
      const hasMessage =
        sessionInput.input.message !== undefined &&
        (typeof sessionInput.input.message !== "string" || sessionInput.input.message.length > 0);
      if (!hasMessage && (sessionInput.input.context?.length ?? 0) === 0) {
        const sanitized = sessionInput.input.history?.length
          ? sanitizeHistoryByUploadPolicy(sessionInput.input.history, adapter.uploadPolicy)
          : [];
        const initialChannel: ChannelBindingRecord = {
          auth: sessionInput.auth ?? null,
          channelKey: channelName,
          ...(sessionInput.continuationToken !== undefined && {
            continuationToken: sessionInput.continuationToken,
          }),
          dispatchedSeq: -1,
          state: JSON.parse(
            JSON.stringify(seedChannelState(adapter.state, asRecord(sessionInput.input.state))),
          ) as JsonObject,
        };
        assertChannelMetaBounds(initialChannel, "initial channel state");
        const claimed = await backend.seedHistory(sessionId, sanitized, initialChannel);
        if (claimed) await backend.prewarm(sessionId);
        return {
          claimedContinuation: claimed,
          events: toReadable(runtime.session(sessionId).stream({ follow: false })),
          sessionId,
        };
      }
      const conflictSend = sessionInput.continuationConflictCommand;
      const { delivery, ignored } = await runDeliver(
        sessionId,
        attachInputText(
          {
            context: sessionInput.input.context,
            history: sessionInput.input.history,
            message: sessionInput.input.message,
            ...(sessionInput.input.metadata !== undefined && {
              metadata: sessionInput.input.metadata,
            }),
            outputSchema: sessionInput.input.outputSchema,
            state: sessionInput.input.state,
          },
          readInputText(sessionInput.input),
        ),
        adapter,
        {
          auth: sessionInput.auth,
          continuationToken: sessionInput.continuationToken,
          deliveryId: sessionInput.idempotencyKey ?? sessionInput.delivery?.deliveryId,
          principalPolicy: conflictSend?.principalPolicy,
          turnPolicy: conflictSend?.turnPolicy,
        },
      );
      return attachCommandDelivery(
        {
          claimedContinuation: !ignored,
          deliveryId: delivery.deliveryId,
          events: toReadable(delivery.stream()),
          sessionId,
        },
        delivery,
      );
    },
    getStreamTailIndex: async (sessionId) => ((await lookup(sessionId))?.nextLineSeq ?? 0) - 1,
    hasRunnableOwner: async (sessionId) => {
      const record = await lookup(sessionId);
      return record !== undefined && !record.linesClosed && !record.channel?.retired;
    },
    resolveActiveSessionId,
    send: async (sessionId, payload, adapter, opts) =>
      (await runDeliver(sessionId, payload, adapter ?? compiled.adapter, opts)).delivery,
    waitUntil,
  });
}

export function createBackendDispatchRuntime(
  runtime: EveRuntime,
  backend: ReturnType<typeof getRuntimeBackend>,
  waitUntil: (promise: Promise<unknown>) => void = (task) => void task.catch(() => undefined),
): Runtime {
  const generationsByChannel = new Map<string, Map<string, number>>();
  const runtimeByChannel = new Map<string, Runtime>();
  const forChannel = (channelName?: string): Runtime => {
    const key =
      channelName && channelName !== "http" && channelName !== "schedule" ? channelName : undefined;
    if (key !== undefined && backend.channels !== undefined) {
      let existing = runtimeByChannel.get(key);
      if (existing === undefined) {
        try {
          const compiled = backend.channels.require(key);
          const generations = generationsByChannel.get(key) ?? new Map<string, number>();
          generationsByChannel.set(key, generations);
          existing = createSingleChannelRuntime({
            backend,
            channelName: key,
            compiled,
            continuationGenerations: generations,
            runtime,
            waitUntil,
          });
          runtimeByChannel.set(key, existing);
        } catch {
          existing = undefined;
        }
      }
      if (existing !== undefined) return existing;
    }
    return createEmbeddedChannelRuntime(runtime, backend, {
      async createSession(sessionInput) {
        const sessionId = `rt_${crypto.randomUUID()}`;
        const delivery = await backend.deliverStepInput(sessionId, {
          auth: sessionInput.auth,
          context: sessionInput.input.context,
          deliveryId: sessionInput.idempotencyKey ?? sessionInput.delivery?.deliveryId,
          history: sessionInput.input.history,
          inputText: readInputText(sessionInput.input),
          message: sessionInput.input.message,
          ...(sessionInput.input.metadata !== undefined && {
            metadata: sessionInput.input.metadata,
          }),
          outputSchema: sessionInput.input.outputSchema,
          waitUntil,
        });
        return attachCommandDelivery(
          {
            claimedContinuation: true,
            deliveryId: delivery.deliveryId,
            events: toReadable(delivery.stream()),
            sessionId,
          },
          delivery,
        );
      },
      getStreamTailIndex: async (sessionId) =>
        ((await backend.readRecord(sessionId))?.nextLineSeq ?? 0) - 1,
      resolveActiveSessionId: async () => undefined,
      send: async (sessionId, payload, _adapter, opts) =>
        await backend.deliverStepInput(sessionId, {
          auth: opts.auth,
          context: payload.context,
          deliveryId: opts.deliveryId,
          history: payload.history,
          inputText: readInputText(payload),
          message: payload.message,
          ...(payload.metadata !== undefined &&
            payload.metadata !== null && { metadata: payload.metadata as JsonObject }),
          outputSchema: payload.outputSchema,
          principalPolicy: opts.principalPolicy,
          turnPolicy: opts.turnPolicy,
          waitUntil,
        }),
      waitUntil,
    });
  };
  const fallback = forChannel(undefined);
  return {
    createSession: (sessionInput) =>
      forChannel(sessionInput.channelName).createSession(sessionInput),
    dispatchContinuation: (dispatchInput) =>
      forChannel(dispatchInput.successor?.channelName).dispatchContinuation(dispatchInput),
    dispatchSession: (dispatchInput) => fallback.dispatchSession(dispatchInput),
    getEventStream: (sessionId, opts) => fallback.getEventStream(sessionId, opts),
    getLineStream: (sessionId, opts) => fallback.getLineStream(sessionId, opts),
    getStreamTailIndex: (sessionId) => fallback.getStreamTailIndex(sessionId),
    prewarmSession: (sessionId) => fallback.prewarmSession!(sessionId),
    resolveContinuation: (token) => fallback.resolveContinuation(token),
  };
}

export function createRuntimeChannelTo(
  runtime: EveRuntime,
  backend: ReturnType<typeof getRuntimeBackend>,
  waitUntil?: (promise: Promise<unknown>) => void,
) {
  const targets: CrossChannelTarget[] = (backend.channels?.entries() ?? []).map(([name, def]) => ({
    adapter: def.adapter,
    definition: def,
    name,
    ...(def.receive !== undefined && { receive: def.receive }),
    ...(def.turnPolicy !== undefined && { turnPolicy: def.turnPolicy }),
  }));
  return createCrossChannelToFn(createBackendDispatchRuntime(runtime, backend, waitUntil), targets);
}

function createSingleChannelHandler(
  runtime: EveRuntime,
  channelName: string,
  options: ChannelHandlerOptions = {},
): FetchHandler {
  const backend = getRuntimeBackend(runtime);
  if (backend.channels === undefined) {
    throw new Error(
      `Channel "${channelName}" is not registered. Use createAgent({ ..., channels: { ${JSON.stringify(channelName)}: channel } }) or createAgent(config, { channels: { ${JSON.stringify(channelName)}: channel } }).`,
    );
  }
  const compiled = backend.channels.require(channelName);
  const httpRoutes = compiled.routes.filter(isHttpRouteDefinition);
  const continuationGenerations = new Map<string, number>();

  return async (request: Request, ctx?: FetchHandlerContext): Promise<Response> => {
    const url = new URL(request.url, "http://localhost");
    const method = request.method.toUpperCase();
    if (method === "OPTIONS" && compiled.cors !== undefined) {
      return new Response(null, {
        headers: buildChannelCorsHeaders(request, compiled.cors),
        status: compiled.cors.preflight?.statusCode ?? 204,
      });
    }

    const withCors = (res: Response) => applyChannelCors(request, res, compiled.cors);
    const pathname = normalizePath(url.pathname, options.basePath);
    if (pathname === undefined) {
      return withCors(Response.json({ error: "Not found.", ok: false }, { status: 404 }));
    }
    const selected = selectRoute(httpRoutes, method, pathname, options.strictPath === true);
    if (selected.kind === "not-found") {
      return withCors(Response.json({ error: "Not found.", ok: false }, { status: 404 }));
    }
    if (selected.kind === "method-not-allowed") {
      return withCors(
        Response.json(
          { error: "Method not allowed.", ok: false },
          { headers: { allow: selected.allowed.join(", ") }, status: 405 },
        ),
      );
    }

    const waitUntil = (task: Promise<unknown>): void => {
      task.catch(() => undefined);
      (ctx?.waitUntil ?? options.waitUntil)?.(task);
    };

    const channelRuntime = createSingleChannelRuntime({
      backend,
      channelName,
      compiled,
      continuationGenerations,
      runtime,
      waitUntil,
    });

    const deliverySource = {
      channelKind: `channel:${channelName}`,
      channelName,
      requestId: crypto.randomUUID(),
    };
    const to = createRuntimeChannelTo(runtime, backend, waitUntil);
    const args: RouteHandlerArgs<any> = {
      ...createChannelOperations({
        adapter: compiled.adapter,
        channelName,
        metadata: deliverySource,
        runtime: channelRuntime,
        turnPolicy: compiled.turnPolicy,
      }),
      attachSession: createAttachSessionFn(channelRuntime, {
        ...deliverySource,
        turnPolicy: compiled.turnPolicy,
      }),
      async describe() {
        const info = await backend.info();
        return { name: info.agentName ?? info.agentId, skills: [], tools: [] };
      },
      experimental: {
        subscriptions: {
          async emit() {
            throw new Error(
              "Channel subscriptions emit() is not configured on createChannelHandler().",
            );
          },
        },
      },
      async invokeTool() {
        throw new Error("invokeTool() is not supported directly from createChannelHandler().");
      },
      async listSkillFiles() {
        return [];
      },
      params: selected.params,
      async readSkill() {
        throw new Error("readSkill() is not supported directly from createChannelHandler().");
      },
      requestIp: null,
      to,
      waitUntil,
    };

    try {
      return withCors(await selected.route.handler(request, args));
    } catch (error) {
      const commandError = sessionCommandErrorResponse(error);
      if (commandError !== undefined) return withCors(commandError);
      const errorId = logError(channelRouteLog, "channel handler threw", error, {
        channel: channelName,
        pathname: url.pathname,
      });
      return withCors(
        Response.json({ error: "Channel handler failed.", errorId, ok: false }, { status: 500 }),
      );
    }
  };
}

function createCompositeChannelHandler(
  runtime: EveRuntime,
  options: ChannelHandlerOptions = {},
): FetchHandler {
  const backend = getRuntimeBackend(runtime);
  const channelEntries = backend.channels?.entries() ?? [];
  if (channelEntries.length === 0) {
    throw new Error(
      "No channels are registered on this agent. Declare `channels` on the agent config or pass `{ channels }` to `createAgent()`.",
    );
  }
  const descriptors: ChannelRouteDescriptor[] = [];
  const handlersByName = new Map<string, FetchHandler>();
  for (const [channelName, compiled] of channelEntries) {
    handlersByName.set(
      channelName,
      createSingleChannelHandler(runtime, channelName, { ...options, strictPath: true }),
    );
    const httpRoutes = compiled.routes.filter(isHttpRouteDefinition);
    for (let i = 0; i < httpRoutes.length; i += 1) {
      const route = httpRoutes[i]!;
      descriptors.push({
        ...(compiled.cors !== undefined && { cors: compiled.cors }),
        exportName: "default",
        kind: "channel",
        logicalPath: `channels/${channelName}.ts`,
        method: route.method.toUpperCase() as ChannelRouteDescriptor["method"],
        name: channelName,
        sourceId: `runtime:channel:${channelName}`,
        sourceKind: "module",
        urlPath: route.path,
      });
    }
  }
  const plan = createCompiledChannelRoutePlan({
    channels: descriptors,
    nodeId: "__root__",
  });

  return async (request: Request, ctx?: FetchHandlerContext): Promise<Response> => {
    const url = new URL(request.url, "http://localhost");
    const method = request.method.toUpperCase();
    const pathname = normalizePath(url.pathname, options.basePath);
    if (pathname === undefined) {
      return Response.json({ error: "Not found.", ok: false }, { status: 404 });
    }
    if (method === "OPTIONS") {
      const preflight = plan.preflight.find(
        (entry) => matchPathPattern(entry.urlPath, pathname) !== undefined,
      );
      if (preflight !== undefined) {
        return new Response(null, {
          headers: buildChannelCorsHeaders(request, preflight.cors),
          status: preflight.cors.preflight?.statusCode ?? 204,
        });
      }
    }
    const allowedMethods: string[] = [];
    for (const descriptor of plan.effective) {
      if (matchPathPattern(descriptor.urlPath, pathname) === undefined) continue;
      if (descriptor.method === method) {
        const handler = handlersByName.get(descriptor.name);
        if (handler !== undefined) return await handler(request, ctx);
      }
      allowedMethods.push(descriptor.method);
    }
    if (allowedMethods.length > 0) {
      return Response.json(
        { error: "Method not allowed.", ok: false },
        { headers: { allow: [...new Set(allowedMethods)].join(", ") }, status: 405 },
      );
    }
    return Response.json({ error: "Not found.", ok: false }, { status: 404 });
  };
}

/**
 * Creates a Fetch handler for all channels declared on `runtime` (using eve's channel route plan),
 * or for a single channel when `channelName` is provided.
 */
export function createChannelHandler(
  runtime: EveRuntime,
  options?: ChannelHandlerOptions,
): FetchHandler;
export function createChannelHandler(
  runtime: EveRuntime,
  channelName: string,
  options?: ChannelHandlerOptions,
): FetchHandler;
export function createChannelHandler(
  runtime: EveRuntime,
  channelNameOrOptions?: string | ChannelHandlerOptions,
  options: ChannelHandlerOptions = {},
): FetchHandler {
  if (typeof channelNameOrOptions === "string") {
    return createSingleChannelHandler(runtime, channelNameOrOptions, options);
  }
  return createCompositeChannelHandler(runtime, channelNameOrOptions);
}
