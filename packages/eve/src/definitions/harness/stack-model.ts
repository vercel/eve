import type { ModelMessage } from "ai";

import type { Approval } from "#approval/definition.js";
import type { ContextContainer } from "#context/container.js";
import type { ContextAccessor, ContextReader } from "#context/key.js";
import type { HistoryState, LiveDynamicModelSelection } from "#context/keys.js";
import type { HitlExecutionHandlers } from "#execution/core/hitl-handlers.js";
import type { Announcement } from "#harness/announcements.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import type {
  PublicAgentDynamicModelResult,
  RuntimeModel,
  RuntimeModelReference,
} from "#shared/agent-definition.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import * as HD from "#shared/harness-definition.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import type { CatalogChannel, CatalogSkill, Route, StepCatalog } from "#shared/step-catalog.js";

export type ModelChoice = LiveDynamicModelSelection;
export type ResolvedModelChoice = { readonly choice: ModelChoice; readonly live?: ModelChoice };
export type HydrateModelReference = (
  reference: RuntimeModelReference,
  model?: RuntimeModel,
) => Promise<RuntimeModelReference>;
export type ResolveHarnessModel = (
  result: PublicAgentDynamicModelResult,
) => ResolvedModelChoice | Promise<ResolvedModelChoice>;

export function tryPromise<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function once<T>(fn: () => T | Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => (made ??= tryPromise(fn));
}

export interface LazyToolSource {
  readonly namespaces: readonly HD.ToolDirectoryNamespace[];
  describe(name: string): Promise<HD.ToolDirectoryEntry | undefined>;
  get?(name: string): HarnessToolDefinition | undefined;
  list(filter?: HD.ToolDirectoryFilter): Promise<readonly HD.ToolDirectoryEntry[]>;
  narrow?(excluded: ReadonlySet<string>): LazyToolSource;
  resolve(name: string): Promise<ToolEntry | undefined>;
}

export type ToolEntry = {
  readonly announcements?: Readonly<Record<string, Announcement>>;
  readonly definition: HarnessToolDefinition;
  readonly route?: Route;
  readonly source?: string;
};

export type ToolTable = {
  readonly agentApproval?: Approval;
  readonly buildCatalog?: (table: ToolTable) => StepCatalog;
  readonly catalog?: StepCatalog;
  readonly channels?: readonly CatalogChannel[];
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly entries: ReadonlyMap<string, ToolEntry>;
  readonly excludedTools?: ReadonlySet<string>;
  readonly lazySource?: LazyToolSource;
  readonly skills: ReadonlyMap<string, CatalogSkill>;
};

export const EMPTY_TOOLS: ToolTable = { connections: [], entries: new Map(), skills: new Map() };
export type AnchoredEntry = { readonly message: HarnessModelMessage; readonly turnId: string };
export type Section = {
  readonly cacheControl?: true;
  readonly key: string;
  readonly order: number;
  readonly part: "base" | "own";
  readonly staticPrefix?: true;
  readonly text: string;
};
export const SECTION_ORDER = {
  approvals: 300,
  dynamicInstructions: 100,
  instructions: 10,
  skills: 40,
  workspace: 20,
} as const;

export const section = (
  key: string,
  text: string,
  options: {
    readonly cacheControl?: true;
    readonly order: number;
    readonly part?: Section["part"];
    readonly staticPrefix?: true;
  },
): Section => ({
  ...(options.cacheControl === true && { cacheControl: true }),
  key,
  order: options.order,
  part: options.part ?? "base",
  ...(options.staticPrefix === true && { staticPrefix: true }),
  text,
});

export type StepInfo = {
  readonly endsTurn: boolean;
  readonly finalReplyOnly: boolean;
  readonly session: Pick<HarnessSession, "outputSchema" | "rootSessionId"> & {
    readonly state?: HarnessSession["state"];
  };
  readonly view?: () => SessionView;
};
export type StepSource = {
  readonly config: { readonly abortSignal?: AbortSignal; readonly harness: HarnessStack };
  readonly ctx: ContextAccessor;
  readonly endsTurn?: boolean;
  readonly finalReplyOnly: boolean;
  readonly session: StepInfo["session"] & { readonly history?: readonly ModelMessage[] };
  readonly view?: () => SessionView;
};
export type ValueRun = {
  readonly abortSignal?: AbortSignal;
  readonly conversation: readonly ModelMessage[];
};
export type CallInput = {
  readonly currentInput: ReadonlySet<HarnessModelMessage>;
  readonly historyState: HistoryState;
  readonly record: readonly HarnessModelMessage[];
};
export type CallRecord = {
  readonly historyState: HistoryState;
  readonly record: readonly HarnessModelMessage[];
};
export type ModelRequestWhere = {
  readonly purpose: "compaction" | "turn";
  readonly turnLiveModel?: RuntimeModel;
  readonly turnModel?: RuntimeModelReference;
};
export type StepWhere = {
  readonly call?: CallInput;
  readonly history?: readonly ModelMessage[];
  readonly metadataOnly?: true;
  readonly model?: ModelRequestWhere;
  readonly signal?: AbortSignal;
  readonly step?: StepInfo;
};
export type HarnessStepDraft = {
  readonly announcements: () => Promise<Readonly<Record<string, Announcement>>>;
  readonly system: () => Promise<readonly Section[]>;
  readonly tools: () => Promise<ToolTable>;
  readonly turnContext: () => Promise<readonly EveModelMessage[]>;
  readonly turnContextShortCircuited?: () => boolean;
};
export type InternalLayerRun = {
  readonly container: ContextReader;
  readonly getModel: () => Promise<HD.HarnessModelSnapshot | undefined>;
  readonly getTools: () => Promise<Readonly<Record<string, HD.HarnessTool>>>;
  readonly mode: "evaluate" | "read";
  readonly model: HD.HarnessModelSnapshot | undefined;
  readonly system: readonly Section[];
  readonly tools: ToolTable;
  readonly where: StepWhere;
};
export type Resolver<T> = (run: InternalLayerRun, below: () => Promise<T>) => Promise<T> | T;

export type HarnessLayer = {
  readonly compiledHook?: true;
  readonly definition?: HD.HarnessDefinition;
  readonly id?: string;
  readonly install?: (ctx: ContextContainer) => Promise<void> | void;
  readonly label: string;
  readonly resolveAnnouncements?: Resolver<Readonly<Record<string, Announcement>>>;
  readonly resolveHarnessModel?: ResolveHarnessModel;
  readonly resolveModel?: Resolver<ModelChoice | undefined>;
  readonly resolveSystem?: Resolver<readonly Section[]>;
  readonly resolveTools?: Resolver<ToolTable>;
  readonly staticTools?: ReadonlyMap<string, ToolEntry>;
};
export type HarnessStack = {
  readonly activeStages: number;
  readonly hitl?: HitlExecutionHandlers;
  readonly hydrateModelReference?: HydrateModelReference;
  readonly layers: readonly HarnessLayer[];
  readonly naked: boolean;
};
export const EMPTY_STACK: HarnessStack = { activeStages: 0, layers: [], naked: false };

export const hasStage = (stack: HarnessStack, stage: HD.InternalHarnessStage): boolean =>
  (stack.activeStages & HD.HARNESS_STAGE[stage]) !== 0;

export const runOnion = <TLayer, TState, TResult>(
  layers: readonly TLayer[],
  initial: TState,
  invoke: (
    layer: TLayer,
    state: TState,
    below: (next?: TState) => Promise<TResult>,
    index: number,
  ) => TResult | Promise<TResult>,
  bottom: (state: TState) => TResult | Promise<TResult>,
  memoize = true,
): Promise<TResult> => {
  const cache = memoize ? new Map<number, Promise<TResult>>() : undefined;
  const runAt = (i: number, s: TState): Promise<TResult> => {
    const hit = cache?.get(i);
    if (hit !== undefined) return hit;
    const p = tryPromise(() =>
      i >= layers.length
        ? bottom(s)
        : invoke(layers[i]!, s, (ov) => runAt(i + 1, ov === undefined ? s : ov), i),
    );
    cache?.set(i, p);
    return p;
  };
  return runAt(0, initial);
};
