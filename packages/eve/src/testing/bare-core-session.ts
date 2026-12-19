import type { ModelMessage } from "ai";
import { onTestFinished } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { coreHost, mergeCoreHost, type HostPorts } from "#context/core-host.js";
import { SandboxKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { harnessContext } from "#definitions/harness/context.js";
import {
  buildToolDirectory,
  EMPTY_TOOLS,
  evaluateStepValues,
  runProjectToolOutput,
  runRequestStage,
  stackOf,
  stepCatalogFromTable,
  stepDraft,
  type HarnessLayer,
  type HarnessStack,
} from "#definitions/harness/stack.js";
import type { CoreAgentInput } from "#embed/bare-core-agent.js";
import { createCoreAgent } from "#embed/core-agent.js";
import {
  createCoreSession,
  type CoreSessionDeliverOptions,
  type CoreSessionHandle,
  type CoreSessionOptions,
} from "#embed/core-session.js";
import { compactHistory } from "#execution/compaction/control.js";
import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
import { defaultBackgroundTasksPort } from "#execution/core/background-tasks.js";
import type { AgentSettings } from "#execution/core/effective-agent-config.js";
import { createKernel } from "#execution/core/kernel-host.js";
import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import { defaultHitlHandlers } from "#execution/hitl/intake.js";
import { resolveToolCallSchedule } from "#execution/tool-port/tool-scheduling.js";
import { ensureSessionProjection, foldPublication } from "#harness/session-machine/current.js";
import type { HarnessToolMap, KernelConfig, StepFn } from "#harness/types.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { RuntimeModelReference } from "#shared/agent-definition.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
import {
  defineHarness,
  defineInternalHarness,
  isHarness,
  stagesOf,
  type Harness,
  type HarnessRequest,
  type ScheduledToolCallInput,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { mockSandbox, type MockSandbox } from "#testing/mocks/mock-sandbox.js";
import type { ToolModelOutput } from "#tools/model-output.js";

export function withBareMockSandbox(
  input?: Parameters<typeof mockSandbox>[0],
  extra?: HostPorts,
): { readonly hostPorts: HostPorts; readonly sandbox: MockSandbox } {
  const sandbox = mockSandbox(input);
  const existingSeed = extra?.host?.stepLifecycle?.seedContext;
  return {
    hostPorts: mergeCoreHost(extra ?? {}, {
      host: {
        stepLifecycle: {
          ...extra?.host?.stepLifecycle,
          seedContext(ctx) {
            ctx.setVirtualContext(SandboxKey, sandbox.access);
            existingSeed?.(ctx);
          },
        },
      },
    }),
    sandbox,
  };
}

export interface BareCoreSendOptions extends CoreSessionDeliverOptions {
  readonly outputSchema?: JsonObject;
}

export interface BareCoreTestSessionOptions
  extends Omit<CoreSessionOptions, "agent">, Omit<CoreAgentInput, "defaultTools"> {
  readonly defaultTools?: boolean;
  readonly sandbox?: boolean | Parameters<typeof mockSandbox>[0];
  readonly use?: readonly Harness[];
}

export interface BareCoreTestSession extends Omit<CoreSessionHandle, "send"> {
  readonly sandbox?: MockSandbox;
  events(): Promise<readonly SessionStreamEvent[]>;
  send(message: string, options?: BareCoreSendOptions): ReturnType<CoreSessionHandle["deliver"]>;
}

export function createBareCoreTestSession(
  options: BareCoreTestSessionOptions,
): BareCoreTestSession {
  const {
    capabilities,
    continuations,
    defaultTools,
    externalUsage,
    harness: explicitHarness,
    hostPorts: explicitHostPorts,
    leaseMs,
    now,
    onChildUsage,
    onEvent,
    sandbox: sandboxOption,
    sessionId,
    storage,
    use,
    ...agentFields
  } = options;

  const sandboxed =
    sandboxOption !== undefined && sandboxOption !== false
      ? withBareMockSandbox(sandboxOption === true ? undefined : sandboxOption, explicitHostPorts)
      : undefined;
  const harness =
    explicitHarness ??
    defineInternalHarness({
      extends: false,
      ...(use !== undefined && use.length > 0 && { use }),
    });

  const session = createCoreSession({
    agent: {
      ...agentFields,
      defaultTools: defaultTools ?? false,
      harness,
    },
    ...(capabilities !== undefined && { capabilities }),
    ...(continuations !== undefined && { continuations }),
    ...(externalUsage !== undefined && { externalUsage }),
    ...((sandboxed?.hostPorts ?? explicitHostPorts) !== undefined && {
      hostPorts: sandboxed?.hostPorts ?? explicitHostPorts,
    }),
    ...(leaseMs !== undefined && { leaseMs }),
    ...(now !== undefined && { now }),
    ...(onChildUsage !== undefined && { onChildUsage }),
    ...(onEvent !== undefined && { onEvent }),
    ...(sessionId !== undefined && { sessionId }),
    ...(storage !== undefined && { storage }),
  });

  try {
    onTestFinished(async () => {
      await session.close();
    });
  } catch {
    void 0;
  }

  return {
    ...session,
    ...(sandboxed !== undefined && { sandbox: sandboxed.sandbox }),
    async events() {
      const collected: SessionStreamEvent[] = [];
      for await (const event of session.stream({ follow: false })) collected.push(event);
      return collected;
    },
    send(message, sendOptions) {
      if (sendOptions?.outputSchema !== undefined) {
        const { outputSchema, ...deliverOptions } = sendOptions;
        return session.deliver(
          {
            ...(deliverOptions.abortSignal !== undefined && {
              abortSignal: deliverOptions.abortSignal,
            }),
            ...(deliverOptions.auth !== undefined && { auth: deliverOptions.auth }),
            ...(deliverOptions.clientContext !== undefined && {
              clientContext: deliverOptions.clientContext,
            }),
            ...(deliverOptions.initiator !== undefined && { initiator: deliverOptions.initiator }),
            ...(deliverOptions.principalPolicy !== undefined && {
              principalPolicy: deliverOptions.principalPolicy,
            }),
            ...(deliverOptions.steeredBy !== undefined && { steeredBy: deliverOptions.steeredBy }),
            ...(deliverOptions.turnPolicy !== undefined && {
              turnPolicy: deliverOptions.turnPolicy,
            }),
            message,
            outputSchema,
          },
          { ...deliverOptions, detached: false },
        );
      }
      return session.send(message, sendOptions);
    },
  };
}

export type HarnessStageInput =
  | {
      readonly stage: "instructions" | "tools";
      readonly conversation?: readonly ModelMessage[];
      readonly ctx?: ContextContainer;
      readonly sessionId?: string;
    }
  | {
      readonly stage: "request";
      readonly request: HarnessRequest;
      readonly ctx?: ContextContainer;
      readonly sessionId?: string;
    }
  | {
      readonly stage: "projectToolOutput";
      readonly toolName: string;
      readonly callId?: string;
      readonly input?: string;
      readonly output: ToolModelOutput;
      readonly isError?: boolean;
      readonly ctx?: ContextContainer;
      readonly sessionId?: string;
    }
  | {
      readonly stage: "scheduleToolCalls";
      readonly calls: readonly ScheduledToolCallInput[];
      readonly ctx?: ContextContainer;
      readonly sessionId?: string;
    };

function stageContext(ctx: ContextContainer | undefined, sessionId: string): ContextContainer {
  const target = ctx ?? new ContextContainer();
  if (!target.has(SessionIdKey)) target.set(SessionIdKey, sessionId);
  if (!target.has(SessionKey)) {
    target.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId,
      turn: { id: "turn_0", sequence: 0 },
    });
  }
  ensureSessionProjection(target, undefined);
  return target;
}

export async function testHarnessStage(
  harness: Harness | HarnessStack,
  input: HarnessStageInput,
): Promise<unknown> {
  const stack: HarnessStack = isHarness(harness) ? stackOf([{ harness, label: "test" }]) : harness;
  const sessionId = input.sessionId ?? "stage-test-session";
  const ctx = stageContext(input.ctx, sessionId);
  const step = {
    config: { harness: stack },
    ctx,
    finalReplyOnly: false,
    session: { rootSessionId: undefined },
  };

  return await contextStorage.run(ctx, async () => {
    if (input.stage === "instructions" || input.stage === "tools") {
      await evaluateStepValues(step, { conversation: input.conversation ?? [] });
      return await stepDraft(step);
    }
    if (input.stage === "request") {
      const base = harnessContext(ctx, { history: [] });
      return await runRequestStage(
        stack,
        () => ({
          ...base,
          announce: () => undefined,
          attempt: 0,
          model: { id: "test-model", provider: "test" },
          purpose: "turn",
          step: 0,
          toolDirectory: buildToolDirectory(stepCatalogFromTable(EMPTY_TOOLS, false), new Map()),
        }),
        async () => input.request,
      );
    }
    if (input.stage === "projectToolOutput") {
      const base = harnessContext(ctx, { history: [] });
      return await runProjectToolOutput(
        stack,
        (storage) => ({
          ...base,
          authoredProjection: false,
          callId: input.callId ?? "call-0",
          input: input.input ?? "{}",
          isError: input.isError ?? false,
          outcome: input.isError ? "error" : "ok",
          setInlineFileStorage: storage.setInlineFileStorage,
          toolName: input.toolName,
        }),
        input.output,
      );
    }
    if (input.stage === "scheduleToolCalls") {
      return await resolveToolCallSchedule(
        stack,
        {
          model: undefined,
          session: { id: sessionId, turnId: "turn_0" },
          state: Object.freeze({}),
          step: 0,
        },
        input.calls,
      );
    }
    return undefined;
  });
}

export interface BareStepRunnerConfig extends Omit<KernelConfig, "ctx" | "harness"> {
  readonly compactOnly?: boolean;
  readonly ctx?: KernelConfig["ctx"];
  readonly extraLayers?: readonly HarnessLayer[];
  readonly harness?: HarnessStack | readonly Harness[];
  readonly tools?: HarnessToolMap;
  readonly agent?: {
    readonly compactionStrategy?: CompactionStrategy;
    readonly harness?: Harness;
    readonly instructions?: string;
    readonly model: RuntimeModelReference;
  } & AgentSettings;
}

function withBareStaticTools(stack: HarnessStack, tools: HarnessToolMap): HarnessStack {
  if (tools.size === 0) return stack;
  const provided = new Set<string>();
  for (const layer of stack.layers) {
    for (const name of Object.keys(layer.definition?.provideTools ?? {})) provided.add(name);
    for (const name of layer.staticTools?.keys() ?? []) provided.add(name);
  }
  const staticTools = new Map(
    [...tools.entries()]
      .filter(
        ([name, tool]) => !provided.has(name) && (!stack.naked || tool.frameworkTool !== true),
      )
      .map(([name, definition]) => [
        name,
        { definition, hidden: definition.deferred === true, name, source: "test" },
      ]),
  );
  if (staticTools.size === 0) return stack;
  return {
    ...stack,
    layers: [...stack.layers, { id: "test.static-tools", label: "test.static-tools", staticTools }],
  };
}

function bareStepStack(
  agent: NonNullable<BareStepRunnerConfig["agent"]>,
  extraHarnesses?: readonly Harness[],
  extraLayers?: readonly HarnessLayer[],
): HarnessStack {
  const harnesses: Harness[] = [
    ...(extraHarnesses ?? []),
    ...(agent.harness !== undefined ? [agent.harness] : []),
    ...(agent.compactionStrategy !== undefined
      ? [defineHarness({ compact: adaptCompactionStrategy(agent.compactionStrategy) })]
      : []),
  ];
  const { harness: stack } = createCoreAgent({
    ...(agent.thresholdPercent !== undefined && {
      compaction: { threshold: agent.thresholdPercent },
    }),
    defaultTools: false,
    ...(harnesses.length > 0 && { harness: defineInternalHarness({ use: harnesses }) }),
    instructions: agent.instructions,
    model: agent.model.id,
    reasoning: agent.reasoning,
  });
  const layers: HarnessLayer[] = [
    ...(extraLayers ?? []),
    ...stack.layers.map((layer): HarnessLayer =>
      layer.id === "core.model"
        ? {
            ...layer,
            resolveModel: (run, below) =>
              run.where.model?.purpose === "compaction"
                ? agent.compactionModel !== undefined
                  ? { reference: agent.compactionModel }
                  : below()
                : { reference: agent.model },
          }
        : layer,
    ),
  ];
  let activeStages = stack.activeStages;
  for (const layer of layers) {
    if (layer.definition !== undefined) activeStages |= stagesOf(layer.definition);
  }
  return { ...stack, activeStages, layers };
}

export function createBareStepRunner({
  agent,
  compactOnly,
  ctx,
  extraLayers,
  harness: explicitHarness,
  tools,
  ...config
}: BareStepRunnerConfig): StepFn {
  const explicitStack = Array.isArray(explicitHarness)
    ? undefined
    : (explicitHarness as HarnessStack | undefined);
  const extraHarnesses = Array.isArray(explicitHarness) ? explicitHarness : undefined;
  if (explicitStack === undefined && agent === undefined) {
    throw new Error("createBareStepRunner requires either agent or harness.");
  }
  const baseHarness = explicitStack ?? bareStepStack(agent!, extraHarnesses, extraLayers);
  const harness = tools === undefined ? baseHarness : withBareStaticTools(baseHarness, tools);
  const base: Omit<KernelConfig, "ctx" | "harness"> = {
    continuations: defaultContinuationDrivers(),
    ...(compactOnly === true && { control: compactHistory }),
    ...config,
    hitl: config.hitl ?? harness.hitl ?? defaultHitlHandlers,
    defaultSettings: {
      ...(agent !== undefined && {
        compactionModel: agent.compactionModel,
        reasoning: agent.reasoning,
        thresholdPercent: agent.thresholdPercent,
      }),
      ...config.defaultSettings,
    },
  };
  return async (session, input) => {
    const hostPorts = mergeCoreHost(
      mergeCoreHost(coreHost(), { host: { backgroundTasks: defaultBackgroundTasksPort } }),
      config.hostPorts ?? {},
    );
    const defaultSession = {
      auth: { current: null, initiator: null },
      sessionId: session.sessionId,
      turn: { id: "turn_0", sequence: 0 },
    };
    const ambient = ctx ?? contextStorage.getStore();
    if (ambient !== undefined) {
      if (!ambient.has(SessionIdKey)) ambient.set(SessionIdKey, session.sessionId);
      if (!ambient.has(SessionKey)) ambient.set(SessionKey, defaultSession);
      return await createKernel({ ...base, ctx: ambient, harness, hostPorts })(session, input);
    }
    const own = new ContextContainer();
    own.set(SessionIdKey, session.sessionId);
    own.set(SessionKey, defaultSession);
    const folding = createKernel({
      ...base,
      ctx: own,
      handleEvent: async (publication, messages) => {
        foldPublication(own, publication);
        await config.handleEvent?.(publication, messages);
      },
      harness,
      hostPorts,
    });
    return await contextStorage.run(own, () => folding(session, input));
  };
}
