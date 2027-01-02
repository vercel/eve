import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Runtime } from "#channel/types.js";
import { STUB_STATE_CONTEXT_KEY } from "#context/key-names.js";
import {
  registerSessionMembersReader,
  registerToolStubVerificationReader,
} from "#execution/hosts.js";
import {
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { getRuntimeBackend, registerLoadedAgent } from "#hosts/runtime/internal.js";
import { createQueueHandler } from "#hosts/runtime/queue-handler.js";
import { createServerAgent } from "#hosts/runtime/server-runtime.js";
import type { EveRuntime } from "#hosts/runtime/types.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { isDefinedModel } from "#models/definition.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import { resolveHostArtifactsSource, type HostRouteRuntime } from "#routes/host-route-runtime.js";
import { eveGlobal } from "#shared/eve-global.js";
import { deriveEveWorldQueueNamespace, EVE_WORLD_QUEUE_ROUTE_PATH } from "#shared/host-mode.js";
import type { StubPlaybackSnapshot } from "#shared/tool-stubs.js";
import { getInProcessToolStubSession } from "#tool-stubs/in-process-state.js";

const VERCEL_REQUEST_CONTEXT_SYMBOL = Symbol.for("@vercel/request-context");

export interface ProductionWorldHostEntry {
  readonly agent: SessionAgent;
  readonly eve: EveRuntime;
  readonly queueHandler: (request: Request) => Promise<Response>;
  readonly runtime: Runtime;
  readonly unregisterMembersReader: () => void;
  readonly unregisterToolStubVerificationReader: () => void;
}

function forwardVercelWaitUntil(promise: Promise<unknown>): void {
  const reader = (
    globalThis as Record<
      symbol,
      { readonly get?: () => { readonly waitUntil?: (task: Promise<unknown>) => void } }
    >
  )[VERCEL_REQUEST_CONTEXT_SYMBOL];
  const waitUntil = reader?.get?.()?.waitUntil;
  if (waitUntil !== undefined) {
    waitUntil(promise);
  } else {
    void Promise.resolve(promise).catch(() => undefined);
  }
}

function hostCacheKey(source: RuntimeCompiledArtifactsSource): string {
  return source.kind === "bundled"
    ? `bundled:${source.sandboxScope}:${source.agentId ?? ""}`
    : `disk:${source.appRoot}:${source.sandboxScope ?? ""}:${source.agentId ?? ""}`;
}

function hostCache(): Map<string, Promise<ProductionWorldHostEntry>> {
  return eveGlobal(
    "eve.production-world-hosts",
    () => new Map<string, Promise<ProductionWorldHostEntry>>(),
  );
}

export async function resolveProductionWorldRuntime(
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): Promise<ProductionWorldHostEntry> {
  const cache = hostCache();
  const key = hostCacheKey(compiledArtifactsSource);
  let pending = cache.get(key);
  if (pending === undefined) {
    pending = (async () => {
      const agent = await resolveSessionAgentFromSource({ compiledArtifactsSource });
      if (agent.config === undefined) {
        throw new Error(
          "WorldActor production host requires a compiled SessionAgent with agent config.",
        );
      }
      const agentName = agent.name ?? agent.config.name ?? agent.id ?? "eve";
      const channels = agent.config.channels;
      const runtimeAppRoot =
        compiledArtifactsSource.kind === "bundled"
          ? join(tmpdir(), "eve-world-sandbox", compiledArtifactsSource.sandboxScope ?? "default")
          : agent.appRoot;
      const agentInput = registerLoadedAgent({
        ...(runtimeAppRoot !== undefined && { appRoot: runtimeAppRoot }),
        config: agent.config,
        id: agent.id,
        ...(agent.name !== undefined && { name: agent.name }),
        resolveModel: agent.resolveModel ?? resolveRuntimeModelReference,
      });
      const channelAliases = new Map<string, string>();
      const continuationGenerations = new Map<string, number>();
      const eve = createServerAgent(
        agentInput,
        {
          ...(channels !== undefined &&
            Object.keys(channels).length > 0 && { channels: channels as never }),
          resolveModel: async (id) => {
            const resolved = await (agent.resolveModel ?? resolveRuntimeModelReference)({ id });
            return isDefinedModel(resolved) ? resolved.id : resolved;
          },
          storage: vercel({
            lazyWorkflowHandoff: true,
            queueConsumerGroup: "default",
            queueNamespace: deriveEveWorldQueueNamespace(agentName),
            queueRoute: EVE_WORLD_QUEUE_ROUTE_PATH,
            runInRequest: true,
            waitUntil: forwardVercelWaitUntil,
          }),
        },
        { channelAliases },
      );
      const backend = getRuntimeBackend(eve);
      const unregisterMembersReader = registerSessionMembersReader(async (sessionId) => {
        const record = await backend.readRecord(sessionId, { allowHandoff: false });
        if (record === undefined) return undefined;
        const continuationToken = record.channel?.continuationToken;
        return {
          ...(continuationToken !== undefined && { address: continuationToken }),
          ...(compiledArtifactsSource.agentId !== undefined && {
            agent: compiledArtifactsSource.agentId,
          }),
          auths: [
            record.auth?.current,
            record.auth?.initiator,
            ...(record.auth?.steeredBy ?? []),
            record.channel?.auth,
          ],
        };
      });
      const unregisterToolStubVerificationReader = registerToolStubVerificationReader(
        async (sessionId) => {
          const record = await backend.readRecord(sessionId, { allowHandoff: false, fresh: true });
          if (record === undefined) return undefined;
          const persisted = record.harnessState?.[STUB_STATE_CONTEXT_KEY] as
            | StubPlaybackSnapshot
            | undefined;
          const inProcess = getInProcessToolStubSession(sessionId);
          const matched = new Set<string>([
            ...(persisted?.matchedRuleIds ?? []),
            ...(inProcess?.matched ?? []),
          ]);
          return {
            error: inProcess?.failure ?? persisted?.failure ?? null,
            matchedRuleIds: [...matched],
          };
        },
      );
      const runtime = createEmbeddedRuntime(eve, {
        continuationGenerations,
        waitUntil: forwardVercelWaitUntil,
      });
      const queueHandler = createQueueHandler(eve);
      return {
        agent,
        eve,
        queueHandler,
        runtime,
        unregisterMembersReader,
        unregisterToolStubVerificationReader,
      };
    })();
    pending.catch(() => {
      if (cache.get(key) === pending) cache.delete(key);
    });
    cache.set(key, pending);
  }
  return await pending;
}

export async function handleWorldQueueRequest(
  hostRuntime: HostRouteRuntime,
  request: Request,
): Promise<Response> {
  const source = resolveHostArtifactsSource(hostRuntime);
  const { queueHandler } = await resolveProductionWorldRuntime(source);
  return await queueHandler(request);
}

export async function closeProductionWorldHosts(): Promise<void> {
  const cache = hostCache();
  const entries = [...cache.values()];
  cache.clear();
  await Promise.allSettled(
    entries.map(async (pending) => {
      const entry = await pending.catch(() => undefined);
      entry?.unregisterMembersReader();
      entry?.unregisterToolStubVerificationReader();
      await entry?.eve.close();
    }),
  );
}
