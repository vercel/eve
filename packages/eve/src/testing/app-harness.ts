import type { ChannelAdapter } from "#channel/adapter.js";
import defaultAgentTool from "#tools/framework/agent.js";
import { webFetch } from "#tools/provided/web-fetch.js";
import defaultWebSearch from "#tools/provided/web-search.js";
import type { ResolvedToolDefinition } from "#compiler/types.js";
import type { ContextContainer } from "#context/container.js";
import type { SessionParent, SessionTurn } from "#context/keys.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { stepCatalog } from "#definitions/harness/stack.js";
import type {
  CreateAgentInstructionEntry,
  CreateAgentSandboxInput,
  CreateAgentSkillEntry,
  CreateAgentToolEntry,
  CreateSubagentEntry,
} from "#embed/create-agent.js";
import {
  createMemoryRuntimeCompiledArtifactsSource,
  installBundledCompiledArtifacts,
} from "#execution/session/runtime-artifacts-source.js";
import {
  createRuntimeSession,
  type RuntimeSession,
  withRuntimeSession,
} from "#execution/session/runtime-session.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { sessionAgentFromConfig } from "#hosts/runtime/lower-agent-config.js";
import {
  defineSandboxProvider,
  type SandboxSessionContext,
  type SandboxSessionIdleOptions,
} from "#sandbox/provider.js";
import type { SandboxAccess } from "#sandbox/state.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import {
  buildActiveSessionContext,
  type ActiveSessionInit,
  runWithActiveSessionContext,
} from "#testing/active-session-context.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import {
  createMinimalHostMetadata,
  toSubagentSpecRecord,
  toToolSpecRecord,
} from "#testing/compile-from-memory.js";
import { mockSandbox, type MockSandbox } from "#testing/mocks/mock-sandbox.js";

interface TestAppDescriptor {
  readonly agent?: {
    readonly definition?: import("#definitions/authoring/agent.js").AgentDefinition;
    readonly limits?: import("#shared/agent-definition.js").AgentLimitsDefinition;
    readonly model?: string;
    readonly name?: string;
  };
  readonly channels?: Readonly<Record<string, unknown>>;
  readonly connections?: Readonly<Record<string, unknown>>;
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly instructions?:
    | CreateAgentInstructionEntry
    | readonly CreateAgentInstructionEntry[]
    | Readonly<Record<string, CreateAgentInstructionEntry>>;
  readonly memory?: unknown;
  readonly sandbox?: CreateAgentSandboxInput;
  readonly schedules?: Readonly<Record<string, unknown>>;
  readonly skills?: Readonly<Record<string, CreateAgentSkillEntry>>;
  readonly subagents?: Readonly<Record<string, CreateSubagentEntry | unknown>>;
  readonly tools?:
    | readonly ResolvedToolDefinition[]
    | Readonly<Record<string, CreateAgentToolEntry>>;
  readonly beforeSandboxStart?: (sessionId: string) => Promise<void>;
  readonly sandboxIdle?: {
    readonly idleTimeoutMs?: number | false;
    readonly onSessionIdle?: (sessionId: string, signal: AbortSignal | undefined) => Promise<void>;
  };
}

export interface RunAsSessionInit {
  readonly sessionId?: string;
  readonly turn?: SessionTurn;
  readonly parent?: SessionParent;
  readonly sandbox?: MockSandbox;
  readonly sandboxAccess?: SandboxAccess;
  readonly channel?: ChannelAdapter<any>;
}

export interface TestRuntime {
  readonly agent: SessionAgent;
  readonly agentConfig: RuntimeAgentDefinition;
  readonly hostMetadata: HostBuildMetadata;
  readonly session: RuntimeSession;
  readonly tools: readonly ResolvedToolDefinition[];
  run<T>(fn: () => Promise<T> | T): Promise<T>;
  runAsSession<T>(
    init: RunAsSessionInit | undefined,
    fn: (ctx: ContextContainer) => Promise<T> | T,
  ): Promise<T>;
  executeTool(
    tool: string | Pick<ResolvedToolDefinition, "name">,
    input: unknown,
  ): Promise<unknown>;
  readonly sandboxCleanups: readonly string[];
  readonly sandboxEvents: readonly string[];
  reset(): void;
}

const DEFAULT_AGENT_NAME = "test-agent";

export const TEST_DEFAULT_MODEL_ID = "openai/gpt-5.4";

const TEST_SANDBOX_PROVIDER_NAME = "eve-test-memory";

function createTestSandboxProvider(
  beforeStart?: (sessionId: string) => Promise<void>,
  idle?: TestAppDescriptor["sandboxIdle"],
) {
  const sessionSandboxes = new Map<string, MockSandbox>();
  const endedSessionIds: string[] = [];
  const events: string[] = [];

  function connect(sessionId: string) {
    let sandbox = sessionSandboxes.get(sessionId);
    if (sandbox === undefined) {
      sandbox = mockSandbox({ id: sessionId });
      sessionSandboxes.set(sessionId, sandbox);
    }
    return sandbox.connection;
  }

  const provider = defineSandboxProvider({
    name: TEST_SANDBOX_PROVIDER_NAME,
    environment: () => ({
      async onSessionEnd(context, _state, { reason }) {
        if (reason === "deleted") events.push(`delete:${context.session.id}`);
        else {
          events.push(`end:${context.session.id}`);
          endedSessionIds.push(context.session.id);
        }
        sessionSandboxes.delete(context.session.id);
      },
      async prepare() {
        return null;
      },
      async start(context) {
        await beforeStart?.(context.session.id);
        events.push(`start:${context.session.id}`);
        return { connection: connect(context.session.id), state: null };
      },
      async resume(context) {
        events.push(`resume:${context.session.id}`);
        return connect(context.session.id);
      },
      ...(idle !== undefined && {
        async onSessionIdle(
          context: SandboxSessionContext,
          _state: unknown,
          options: SandboxSessionIdleOptions,
        ) {
          events.push(`idle:${context.session.id}`);
          await idle.onSessionIdle?.(context.session.id, options.signal);
        },
      }),
    }),
  });
  return {
    clear: () => {
      sessionSandboxes.clear();
      endedSessionIds.length = 0;
      events.length = 0;
    },
    endedSessionIds,
    events,
    provider,
  };
}

export async function createTestRuntime(descriptor: TestAppDescriptor = {}): Promise<TestRuntime> {
  const sandboxes = createTestSandboxProvider(
    descriptor.beforeSandboxStart,
    descriptor.sandboxIdle,
  );
  const environment = sandboxes.provider.environment(
    descriptor.sandboxIdle?.idleTimeoutMs === undefined
      ? undefined
      : { idleTimeoutMs: descriptor.sandboxIdle.idleTimeoutMs },
  );
  const resolvedTools = Array.isArray(descriptor.tools) ? descriptor.tools : [];
  const authoredTools = toToolSpecRecord(descriptor.tools);
  const config = descriptor.agent?.definition ?? {
    limits: descriptor.agent?.limits,
    model: descriptor.agent?.model ?? TEST_DEFAULT_MODEL_ID,
  };
  const tools =
    config.defaultTools === false
      ? authoredTools
      : {
          web_fetch: webFetch,
          web_search: defaultWebSearch,
          agent: defaultAgentTool,
          ...authoredTools,
        };
  const name = descriptor.agent?.name ?? DEFAULT_AGENT_NAME;
  const rawSandbox = descriptor.sandbox ?? {
    environment,
    select: defineSandbox(({ session }) => {
      sandboxes.events.push(`definition:${session.id}`);
      return environment.open();
    }),
  };
  const sandbox =
    typeof rawSandbox === "object" && rawSandbox !== null && "default" in rawSandbox
      ? rawSandbox.environment !== undefined
        ? { environment: rawSandbox.environment, select: rawSandbox.default }
        : rawSandbox.default
      : rawSandbox;
  const agentConfig = {
    ...config,
    id: name,
    model: config.model,
    name,
    ...(descriptor.channels !== undefined && { channels: descriptor.channels }),
    ...(descriptor.connections !== undefined && { connections: descriptor.connections }),
    ...(descriptor.hooks !== undefined && { hooks: descriptor.hooks }),
    ...(descriptor.instructions !== undefined && { instructions: descriptor.instructions }),
    ...(descriptor.memory !== undefined && { memory: descriptor.memory }),
    sandbox,
    ...(descriptor.schedules !== undefined && { schedules: descriptor.schedules }),
    ...(descriptor.skills !== undefined && { skills: descriptor.skills }),
    ...(descriptor.subagents !== undefined && {
      subagents: toSubagentSpecRecord(descriptor.subagents),
    }),
    ...(tools !== undefined && { tools }),
  } as RuntimeAgentDefinition;

  const appRoot = "/virtual/eve-memory-app";
  const hostMetadata = createMinimalHostMetadata({ agentName: name, appRoot });
  const modelMetadata = await createCompiledRuntimeModelCatalogLoader(appRoot).loadModelMetadata();
  const source = createMemoryRuntimeCompiledArtifactsSource({
    agentConfig,
    appRoot,
    hostMetadata,
    id: name,
    metadata: null,
    modelMetadata,
  });
  const preparedArtifacts = createSandboxPreparedArtifactsManifest([
    { artifact: null, nodeId: "__root__", providerName: TEST_SANDBOX_PROVIDER_NAME },
  ]);
  const agent = sessionAgentFromConfig(agentConfig, {
    appRoot,
    compiledArtifactsSource: source,
    hostMetadata,
    id: name,
    modelMetadata: async () => modelMetadata,
    name,
    preparedArtifacts: () => preparedArtifacts,
  });
  const session = createRuntimeSession(name);

  function install(): void {
    installBundledCompiledArtifacts({
      agentConfig,
      hostMetadata,
      modelMetadata,
      sandboxPreparedArtifacts: preparedArtifacts,
    });
  }

  async function run<T>(fn: () => Promise<T> | T): Promise<T> {
    return await withRuntimeSession(session, async () => {
      install();
      return await fn();
    });
  }

  async function runAsSession<T>(
    init: RunAsSessionInit | undefined,
    fn: (ctx: ContextContainer) => Promise<T> | T,
  ): Promise<T> {
    const sandboxArg = init?.sandboxAccess ?? init?.sandbox?.access;
    const sessionInit: ActiveSessionInit = {
      sessionId: init?.sessionId ?? "session_test",
      turn: init?.turn ?? { id: "turn_test_001", sequence: 1 },
      ...(init?.parent !== undefined && { parent: init.parent }),
      ...(sandboxArg !== undefined && { sandbox: sandboxArg }),
      ...(init?.channel !== undefined && { channel: init.channel }),
    };
    return await run(() => runWithActiveSessionContext(sessionInit, fn));
  }

  function reset(): void {
    session.compiledArtifacts = null;
    session.agentCache.clear();
    session.agentCacheKeyBySourceKey.clear();
    sandboxes.clear();
    session.describedAgents.clear();
  }

  async function executeTool(
    tool: string | Pick<ResolvedToolDefinition, "name">,
    input: unknown,
  ): Promise<unknown> {
    const toolName = typeof tool === "string" ? tool : tool.name;
    return await run(async () => {
      return await runAsSession(undefined, async (ctx) => {
        ctx.set(SessionAgentKey, agent);
        const harness = await agent.harness();
        const catalog = await stepCatalog({
          config: { harness },
          ctx,
          endsTurn: false,
          finalReplyOnly: false,
          session: {},
        });
        const definition = catalog.advertised.get(toolName);
        if (definition === undefined) throw new Error(`Tool "${toolName}" is not installed.`);
        if (definition.execute === undefined) {
          throw new Error(`Tool "${toolName}" is not executable.`);
        }
        return await definition.execute(input, { messages: [], toolCallId: "call_test" });
      });
    });
  }

  return {
    agent,
    agentConfig,
    executeTool,
    hostMetadata,
    reset,
    run,
    runAsSession,
    sandboxCleanups: sandboxes.endedSessionIds,
    sandboxEvents: sandboxes.events,
    session,
    tools: resolvedTools,
  };
}

export { buildActiveSessionContext };
