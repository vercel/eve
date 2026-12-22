import type {
  AgentInstructionsSpec,
  AgentNodeSpec,
  AgentSandboxSpec,
  AgentSkillSpec,
  AgentSubagentSpec,
  AgentToolSpec,
} from "#compiler/agent-graph/spec.js";
import type { ChannelAdapter } from "#channel/adapter.js";
import { buildAgentGraph } from "#compiler/build-agent-graph.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import type { SessionParent, SessionTurn } from "#context/keys.js";
import type { ContextContainer } from "#context/container.js";
import { fromAgentGraph } from "#compiler/stack/compiled-agent.js";
import { createNodeHarnessTools } from "#execution/node-step.js";
import {
  buildActiveSessionContext,
  type ActiveSessionInit,
  runWithActiveSessionContext,
} from "#testing/active-session-context.js";
import { toToolSpecRecord } from "#testing/compile-from-memory.js";
import { mockSandbox, type MockSandbox } from "#testing/mocks/mock-sandbox.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import type { AgentGraph } from "#runtime/graph.js";
import { installBundledCompiledArtifacts } from "#runtime/loaders/bundled-artifacts.js";
import {
  createRuntimeSession,
  type RuntimeSession,
  withRuntimeSession,
} from "#runtime/sessions/runtime-session.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { ResolvedToolDefinition } from "#runtime/types.js";
import {
  defineSandboxProvider,
  type SandboxSessionContext,
  type SandboxSessionIdleOptions,
} from "#sandbox/provider.js";
import type { SandboxAccess } from "#sandbox/state.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";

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
  readonly instructions?: AgentInstructionsSpec;
  readonly memory?: unknown;
  readonly sandbox?: AgentSandboxSpec;
  readonly schedules?: Readonly<Record<string, unknown>>;
  readonly skills?: Readonly<Record<string, AgentSkillSpec>>;
  readonly subagents?: Readonly<Record<string, AgentSubagentSpec>>;
  readonly tools?: readonly ResolvedToolDefinition[] | Readonly<Record<string, AgentToolSpec>>;
  readonly beforeSandboxStart?: (sessionId: string) => Promise<void>;
  readonly sandboxIdle?: {
    readonly idleTimeoutMs?: number | false;
    readonly onSessionIdle?: (
      sessionId: string,
      signal: AbortSignal | undefined,
    ) => Promise<import("#public/sandbox/provider.js").SandboxUsage | void>;
    readonly onSessionEnd?: (
      sessionId: string,
      reason: import("#public/sandbox/provider.js").SandboxSessionEndOptions["reason"],
      context: import("#public/sandbox/provider.js").SandboxSessionContext,
    ) => Promise<import("#public/sandbox/provider.js").SandboxUsage | void>;
    readonly onStop?: (
      sessionId: string,
    ) => Promise<import("#public/sandbox/provider.js").SandboxUsage | void>;
    readonly onResume?: (
      sessionId: string,
      context: import("#public/sandbox/provider.js").SandboxSessionContext,
    ) => Promise<void> | void;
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
  readonly graph: AgentGraph;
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
    if (idle?.onStop === undefined) return sandbox.connection;
    const baseStop = sandbox.connection.stop.bind(sandbox.connection);
    return {
      ...sandbox.connection,
      async stop() {
        await baseStop();
        return await idle.onStop?.(sessionId);
      },
    };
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
        return await idle?.onSessionEnd?.(context.session.id, reason, context);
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
        await idle?.onResume?.(context.session.id, context);
        return connect(context.session.id);
      },
      ...(idle !== undefined && {
        async onSessionIdle(
          context: SandboxSessionContext,
          _state: unknown,
          options: SandboxSessionIdleOptions,
        ) {
          events.push(`idle:${context.session.id}`);
          return await idle.onSessionIdle?.(context.session.id, options.signal);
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
  const tools = toToolSpecRecord(descriptor.tools);
  const config = descriptor.agent?.definition ?? {
    limits: descriptor.agent?.limits,
    model: descriptor.agent?.model ?? TEST_DEFAULT_MODEL_ID,
  };
  const root: AgentNodeSpec = {
    ...config,
    model: config.model as AgentNodeSpec["model"],
    name: descriptor.agent?.name ?? DEFAULT_AGENT_NAME,
    ...(descriptor.channels !== undefined && { channels: descriptor.channels }),
    ...(descriptor.connections !== undefined && { connections: descriptor.connections }),
    ...(descriptor.hooks !== undefined && { hooks: descriptor.hooks }),
    ...(descriptor.instructions !== undefined && { instructions: descriptor.instructions }),
    ...(descriptor.memory !== undefined && { memory: descriptor.memory }),
    sandbox: descriptor.sandbox ?? {
      environment,
      default: defineSandbox(({ session }) => {
        sandboxes.events.push(`definition:${session.id}`);
        return environment.open();
      }),
    },
    ...(descriptor.schedules !== undefined && { schedules: descriptor.schedules }),
    ...(descriptor.skills !== undefined && { skills: descriptor.skills }),
    ...(descriptor.subagents !== undefined && { subagents: descriptor.subagents }),
    ...(tools !== undefined && { tools }),
  };

  const name = descriptor.agent?.name ?? DEFAULT_AGENT_NAME;
  const graph = await buildAgentGraph(
    { appRoot: "/virtual/eve-memory-app", root },
    { sourcePrefix: `memory:${name}:` },
  );
  if (graph.compiledArtifactsSource.kind !== "memory") {
    throw new Error("Expected in-memory compiled artifacts from buildAgentGraph().");
  }
  const { hostMetadata, modelMetadata } = graph.compiledArtifactsSource;
  const agent = fromAgentGraph(graph);
  const session = createRuntimeSession(descriptor.agent?.name ?? DEFAULT_AGENT_NAME);

  function install(): void {
    installBundledCompiledArtifacts({
      graph,
      hostMetadata,
      modelMetadata,
      sandboxPreparedArtifacts: createSandboxPreparedArtifactsManifest([
        { artifact: null, nodeId: "__root__", providerName: TEST_SANDBOX_PROVIDER_NAME },
      ]),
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
    const sandbox = init?.sandboxAccess ?? init?.sandbox?.access;
    const sessionInit: ActiveSessionInit = {
      sessionId: init?.sessionId ?? "session_test",
      turn: init?.turn ?? { id: "turn_test_001", sequence: 1 },
      ...(init?.parent !== undefined && { parent: init.parent }),
      ...(sandbox !== undefined && { sandbox }),
      ...(init?.channel !== undefined && { channel: init.channel }),
    };
    return await run(() => runWithActiveSessionContext(sessionInit, fn));
  }

  function reset(): void {
    session.compiledArtifacts = null;
    session.bundleCache.clear();
    session.bundleCacheKeyBySourceKey.clear();
    sandboxes.clear();
    session.describedAgents.clear();
  }

  async function executeTool(
    tool: string | Pick<ResolvedToolDefinition, "name">,
    input: unknown,
  ): Promise<unknown> {
    const name = typeof tool === "string" ? tool : tool.name;
    return await run(async () => {
      const definition = createNodeHarnessTools({ node: graph.root }).get(name);
      if (definition === undefined) throw new Error(`Tool "${name}" is not installed.`);
      if (definition.execute === undefined) throw new Error(`Tool "${name}" is not executable.`);
      return await definition.execute(input, { messages: [], toolCallId: "call_test" });
    });
  }

  return {
    agent,
    executeTool,
    graph,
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
