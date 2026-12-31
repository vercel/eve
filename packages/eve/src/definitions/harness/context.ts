import type { ModelMessage } from "ai";

import { buildBaseToolContext } from "#context/build-base-tool-context.js";
import { contextStorage } from "#context/container.js";
import { hostOf } from "#context/core-host.js";
import type { ContextReader } from "#context/key.js";
import { PendingDataPublicationsKey, ToolChannelKey } from "#context/keys.js";
import { sessionFrameOf } from "#definitions/frame.js";
import { declarationVersionFor, overrideDeclarationVersion } from "#definitions/memo-version.js";
import {
  FRAMEWORK_TOOL,
  isInteractionOnly,
  programOf,
  registrationOf,
  TOOL_REGISTRATION,
} from "#execution/core/tool-registration.js";
import { fromAiSdkMessage, fromAiSdkMessages } from "#execution/model-port/message-codec.js";
import { renderFinalOutputWhileWorkingError } from "#execution/tasks/render.js";
import { AUTHOR_KIND_KEY } from "#harness/messages.js";
import { taskRequestKindsFor } from "#protocol/session-projection/task-requests.js";
import { isRootOnlyTool, startsTasks, type HarnessToolDefinition } from "#harness/execute-tool.js";
import { appliedSession, currentView, enteredView } from "#harness/session-machine/current.js";
import type { HarnessSession } from "#harness/types.js";
import { holdingDetachedTaskIds } from "#kernel/continuation.js";
import { SESSION_STATE_KEYS, sessionStateSlot } from "#kernel/session-state.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import type { EmitDataOptions } from "#protocol/session-events/families/data.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { eveModelMessageText } from "#shared/eve-message.js";
import type { JsonObject } from "#shared/json.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import {
  isBrandedTool,
  normalizeInstructionsInput,
  type HarnessModelSnapshot,
  type HarnessObserverContext,
  type HarnessTaskEntry,
  type HarnessTasksSnapshot,
  type HarnessTool,
  type InstructionBlock,
  type InstructionsInput,
} from "#shared/harness-definition.js";
import { detachedContinuations } from "#harness/session-machine/view.js";
import {
  assertWebSearchToolName,
  isBrandedWebSearchTool,
  isWebSearchToolDefinition,
  resolveWebSearchActivityLabel,
  WEB_SEARCH_TOOL_DESCRIPTION,
  type WebSearchSelection,
  type WebSearchToolDefinition,
} from "#shared/web-search.js";
import type { ToolContext, ToolDefinition } from "#tools/definition.js";
import {
  defineJsonSchema,
  serializeInputSchema,
  toInputSchema,
  toOutputSchema,
  UNSPECIFIED_INPUT_SCHEMA,
} from "#tools/schema.js";
import {
  once,
  tryPromise,
  type InternalLayerRun,
  type Section,
  type ToolEntry,
  type ToolTable,
} from "#definitions/harness/stack-model.js";

const REPLY_TOOL_DESCRIPTION =
  "Reply with your final answer in the required structure by calling this tool. Call it when you are done, as your final step; do not answer in prose.";

const activeStore = () => contextStorage.getStore();

export function structuredReplyTool(
  schema: JsonObject,
  options?: {
    readonly framework?: boolean;
    readonly session?: Pick<HarnessSession, "state">;
  },
): ToolDefinition<any, any> {
  const toolSchema = defineJsonSchema(schema);
  const tool = {
    [TOOL_BRAND]: true as const,
    description: REPLY_TOOL_DESCRIPTION,
    endsTurn: true as const,
    execute: async (value: unknown) => {
      const ctx = activeStore();
      const session = options?.session ?? (ctx && appliedSession<HarnessSession>(ctx));
      const working = session?.state
        ? holdingDetachedTaskIds(detachedContinuations(session.state))
        : [];
      if (working.length) throw new Error(renderFinalOutputWhileWorkingError(working));
      return value as JsonValue;
    },
    inputSchema: toolSchema,
    label: false as const,
    outputSchema: toolSchema,
  };
  if (options?.framework === true) {
    Object.defineProperty(tool, FRAMEWORK_TOOL, { enumerable: true, value: true });
    Object.assign(tool, { agentApprovalIncluded: true });
  }
  return tool as ToolDefinition<any, any>;
}

export type HarnessWhere = {
  readonly finalReplyOnly?: boolean;
  readonly history: readonly ModelMessage[];
  readonly instructions?: readonly InstructionBlock[];
  readonly model?: HarnessModelSnapshot;
  readonly outputSchema?: JsonObject;
  readonly session?: Pick<HarnessSession, "state">;
  readonly sessionId?: string;
  readonly tasks?: HarnessTasksSnapshot;
  readonly tools?: Readonly<Record<string, HarnessTool>>;
  readonly view?: SessionView;
};

export function tasksSnapshotOf(
  container: ContextReader | undefined = activeStore(),
  options?: {
    readonly finalReplyOnly?: boolean;
    readonly session?: Pick<HarnessSession, "state">;
    readonly view?: SessionView;
  },
): HarnessTasksSnapshot | undefined {
  if (container === undefined) return undefined;
  const session = options?.session ?? appliedSession<HarnessSession>(container);
  if (session === undefined) return undefined;
  const detached = detachedContinuations(session.state).filter(
    (entry) => entry.task?.status !== "cancelled",
  );
  const resolvedView = options?.view ?? enteredView(container);
  const workingEntries = detached.filter((entry) => entry.task?.status !== "idle");
  const idleEntries = detached.filter((entry) => entry.task?.status === "idle").slice(-10);
  const kinds =
    resolvedView !== undefined && workingEntries.length > 0
      ? taskRequestKindsFor(
          resolvedView,
          workingEntries.map((entry) => entry.task?.taskId ?? entry.callId),
        )
      : undefined;
  const working: HarnessTaskEntry[] = workingEntries.map((entry) => {
    const id = entry.task?.taskId ?? entry.callId;
    const waitingOn = kinds?.get(id);
    const hasWaitingOn = waitingOn !== undefined && waitingOn.length > 0;
    const personWait =
      hasWaitingOn ||
      entry.task?.waitingOn === "person" ||
      (entry.waiting?.askIds?.length ?? 0) > 0;
    return {
      id,
      status: personWait ? "waiting_on_person" : "working",
      tool: entry.task?.toolName ?? entry.kind,
      ...(hasWaitingOn && { waitingOn }),
    };
  });
  const workingIds = new Set(working.map((entry) => entry.id));
  const idle: HarnessTaskEntry[] = idleEntries.map((entry) => ({
    id: entry.task?.taskId ?? entry.callId,
    status: "idle",
    tool: entry.task?.toolName ?? entry.kind,
  }));
  const idleIds = new Set(idle.map((entry) => entry.id));
  const childSessions = sessionStateSlot<
    Readonly<
      Record<
        string,
        {
          readonly cancelled?: boolean;
          readonly closed?: boolean;
          readonly error?: string;
          readonly resumable?: boolean;
          readonly state?: string;
          readonly target?: string;
          readonly toolName?: string;
        }
      >
    >
  >(SESSION_STATE_KEYS.childSessions).read(session.state);
  if (childSessions !== undefined) {
    for (const [id, record] of Object.entries(childSessions)) {
      if (
        record?.resumable !== true ||
        record.closed === true ||
        record.cancelled === true ||
        record.error !== undefined ||
        (record.state !== undefined && record.state !== "idle") ||
        workingIds.has(id) ||
        idleIds.has(id)
      ) {
        continue;
      }
      idleIds.add(id);
      idle.push({
        id,
        status: "idle",
        tool:
          typeof record.toolName === "string"
            ? record.toolName
            : typeof record.target === "string"
              ? record.target
              : "agent",
      });
    }
  }
  return {
    ...(options?.finalReplyOnly !== undefined && { finalReplyOnly: options.finalReplyOnly }),
    idle: idle.slice(-10),
    pendingResults: 0,
    working,
  };
}

export { once, tryPromise };

export function harnessObserverContext(
  container: ContextReader,
  where: Pick<
    HarnessWhere,
    "finalReplyOnly" | "history" | "outputSchema" | "session" | "sessionId" | "tasks" | "view"
  >,
): HarnessObserverContext {
  const view = where.view ?? currentView(container);
  const frame = sessionFrameOf(container, {
    outputSchema: where.outputSchema,
    sessionId: where.sessionId,
    view,
  });
  const turnId = frame.turn?.status === "settled" ? undefined : frame.turn?.id;
  const rawUserMsgs =
    turnId === undefined
      ? []
      : where.history.filter((m) => {
          if (m.role !== "user") return false;
          const raw = m as {
            readonly kind?: unknown;
            readonly metadata?: Readonly<Record<string, unknown>>;
          };
          const authorKind = raw.metadata?.[AUTHOR_KIND_KEY];
          const kind = typeof authorKind === "string" ? authorKind : raw.kind;
          return kind === "user" && raw.metadata?.["eve.turn"] === turnId;
        });
  const input =
    turnId === undefined
      ? ""
      : rawUserMsgs.length > 0
        ? rawUserMsgs.map((m) => eveModelMessageText(fromAiSdkMessage(m))).join("\n")
        : (frame.turn?.input ?? [])
            .flatMap((p) => (p.kind === "text" ? [p.text ?? ""] : []))
            .join("\n");
  const getHistory = once((): readonly EveModelMessage[] => fromAiSdkMessages(where.history));
  const getTasks = once(
    () =>
      where.tasks ??
      tasksSnapshotOf(container, {
        finalReplyOnly: where.finalReplyOnly,
        session: where.session,
        view,
      }),
  );
  return {
    ...frame,
    getHistory,
    getTasks,
    input,
  };
}

export function observerCtxFor(run: InternalLayerRun): HarnessObserverContext {
  const s = run.where.step;
  const base = harnessObserverContext(run.container, {
    finalReplyOnly: s?.finalReplyOnly,
    history: run.where.history ?? run.where.call?.record ?? [],
    outputSchema: s?.session.outputSchema,
    session: s?.session,
    view: s?.view?.().projection.view,
  });
  return run.where.signal !== undefined ? { ...base, abortSignal: run.where.signal } : base;
}

export function toPublicTool(name: string, { definition, source }: ToolEntry): HarnessTool {
  const src = source ?? definition.source;
  return {
    description: definition.description,
    name,
    ...(src !== undefined && { source: src }),
    ...(startsTasks(definition) && { startsTasks: true }),
    visibility: definition.deferred === true ? "deferred" : "direct",
  };
}

export function toPublicTools(table: ToolTable, subagent = false): Record<string, HarnessTool> {
  const tools: Record<string, HarnessTool> = {};
  for (const [name, entry] of table.entries) {
    if (subagent && isRootOnlyTool(entry.definition)) continue;
    tools[name] = toPublicTool(name, entry);
  }
  for (const { connectionName: name, description = "" } of table.connections) {
    tools[name] ??= {
      description,
      name,
      source: `connection:${name}`,
      visibility: "deferred",
    };
  }
  return tools;
}

function resolveToolHidden(t: HarnessTool, label: string, name: string): boolean {
  if (t.visibility !== "direct" && t.visibility !== "deferred") {
    throw new Error(
      `"${label}" set invalid visibility "${String(t.visibility)}" on tool "${name}".`,
    );
  }
  return t.visibility === "deferred";
}

export function mergeProvidedTools(
  table: ToolTable,
  provided: ReadonlyMap<string, ToolEntry>,
  label: string,
): ToolTable {
  if (provided.size === 0) return table;
  const entries = new Map(table.entries);
  const conns = new Set(table.connections.map((c) => c.connectionName));
  for (const [name, entry] of provided) {
    if (entries.has(name) || conns.has(name)) {
      throw new Error(
        `"${label}" provided tool "${name}" that collides with a tool from the layers below.`,
      );
    }
    entries.set(name, entry);
  }
  let excludedTools = table.excludedTools;
  if (excludedTools !== undefined) {
    for (const name of provided.keys()) {
      if (excludedTools.has(name)) {
        if (excludedTools === table.excludedTools) excludedTools = new Set(table.excludedTools);
        (excludedTools as Set<string>).delete(name);
      }
    }
  }
  return {
    ...table,
    catalog: undefined,
    entries,
    ...(excludedTools !== undefined && { excludedTools }),
  };
}

const PROVIDE_TOOLS_HINT = "Declare executable tools statically in tools.";

export function fromPublicTools(
  table: ToolTable,
  tools: Readonly<Record<string, HarnessTool>>,
  label: string,
  resolvedLazy?: ReadonlyMap<string, ToolEntry>,
): ToolTable {
  const fail = (msg: string): never => {
    throw new Error(`"${label}" ${msg}`);
  };
  const entries = new Map<string, ToolEntry>();
  const connections: ResolvedConnectionDefinition[] = [];
  const byConn = new Map(table.connections.map((c) => [c.connectionName, c]));
  for (const [name, tool] of Object.entries(tools)) {
    if (tool === undefined) continue;
    if (typeof tool !== "object" || tool === null) {
      fail(`returned an invalid tool entry for "${name}". Pass a tool from below().`);
    }
    if (
      isBrandedTool(tool) ||
      typeof (tool as { readonly execute?: unknown }).execute === "function"
    ) {
      fail(
        `returned a defineTool() entry for "${name}" from dynamic tools(). ${PROVIDE_TOOLS_HINT}`,
      );
    }
    const existing = tool as HarnessTool;
    const entry = table.entries.get(name) ?? resolvedLazy?.get(name);
    if (entry !== undefined && existing.name === name) {
      const prev = entry.definition.deferred === true;
      const next = resolveToolHidden(existing, label, name);
      const descChanged = existing.description !== entry.definition.description;
      entries.set(
        name,
        !descChanged && next === prev
          ? entry
          : {
              ...entry,
              definition: {
                ...entry.definition,
                deferred: next,
                description: existing.description,
                ...(descChanged && {
                  version: overrideDeclarationVersion(entry.definition.version, {
                    description: existing.description,
                  }),
                }),
              },
            },
      );
      continue;
    }
    const conn = byConn.get(name);
    if (conn !== undefined && existing.name === name) {
      byConn.delete(name);
      connections.push(
        existing.description === (conn.description ?? "")
          ? conn
          : { ...conn, description: existing.description },
      );
      continue;
    }
    fail(`offered a tool "${existing.name}" the layers below don't have. ${PROVIDE_TOOLS_HINT}`);
  }
  let excludedTools = table.excludedTools;
  const exclude = (name: string) => {
    if (excludedTools === table.excludedTools) excludedTools = new Set(table.excludedTools);
    (excludedTools as Set<string>).add(name);
  };
  for (const name of [...table.entries.keys(), ...(resolvedLazy?.keys() ?? [])]) {
    if (!entries.has(name)) exclude(name);
  }
  const narrowBy =
    byConn.size > 0 || excludedTools !== table.excludedTools
      ? new Set([...byConn.keys(), ...(excludedTools ?? [])])
      : undefined;
  const lazySource =
    narrowBy !== undefined && narrowBy.size > 0 && table.lazySource?.narrow
      ? table.lazySource.narrow(narrowBy)
      : table.lazySource;
  return {
    ...table,
    catalog: undefined,
    connections,
    entries,
    ...(excludedTools !== undefined && { excludedTools }),
    lazySource,
  };
}

const isStaticPrefix = (e: Section): boolean =>
  e.part === "base" && e.cacheControl !== true && e.staticPrefix === true;

function composeFrameworkSections(sections: readonly Section[]): readonly Section[] {
  const ordered = [...sections]
    .filter((e) => e.text !== "")
    .sort((a, b) => (a.part === "own" ? 1 : 0) - (b.part === "own" ? 1 : 0) || a.order - b.order);
  const out: Section[] = [];
  for (let i = 0; i < ordered.length;) {
    const cur = ordered[i]!;
    if (!isStaticPrefix(cur)) {
      out.push(cur);
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < ordered.length && isStaticPrefix(ordered[end]!)) end += 1;
    out.push(
      end === i + 1
        ? cur
        : {
            key: cur.key,
            order: cur.order,
            part: "base",
            staticPrefix: true,
            text: ordered
              .slice(i, end)
              .map((e) => e.text)
              .join("\n\n"),
          },
    );
    i = end;
  }
  return out;
}

export const partsOf = (sections: readonly Section[]): readonly InstructionBlock[] =>
  composeFrameworkSections(sections).map((e) =>
    e.cacheControl === true ? { cacheControl: true as const, text: e.text } : { text: e.text },
  );

export function sectionsOf(
  below: readonly Section[],
  parts: InstructionsInput,
  label: string,
): readonly Section[] {
  const blocks = normalizeInstructionsInput(parts, label);
  const ordered = composeFrameworkSections(below);
  const byText = new Map<string, Section[]>();
  for (const e of ordered) {
    const bucket = byText.get(e.text);
    if (bucket) bucket.push(e);
    else byText.set(e.text, [e]);
  }
  return blocks.map(({ cacheControl, text }, order) => {
    const reused = byText.get(text)?.shift();
    const cc = cacheControl === true ? { cacheControl: true as const } : undefined;
    if (reused !== undefined) {
      const { cacheControl: _, staticPrefix: _s, ...rest } = reused;
      return { ...rest, ...cc, order };
    }
    const slot = ordered[order];
    const own = slot?.part === "own" && !blocks.some((b) => b.text === slot.text);
    return { ...cc, key: own ? slot.key : label, order, part: own ? "own" : "base", text };
  });
}

export function webSearchHarnessToolDefinition(
  name: string,
  selection: WebSearchSelection,
  options?: { readonly version?: string },
): HarnessToolDefinition {
  assertWebSearchToolName(name);
  return {
    behavior: {
      availability: [],
      handling: {
        kind: "provider-tool",
        ...selection,
      },
    },
    description: WEB_SEARCH_TOOL_DESCRIPTION,
    frameworkTool: true,
    inputSchema: UNSPECIFIED_INPUT_SCHEMA,
    label: { start: resolveWebSearchActivityLabel },
    name,
    ...(options?.version !== undefined && { version: options.version }),
  };
}

export function coreToolDefinition(
  name: string,
  def:
    | (Omit<ToolDefinition<any, any>, "execute"> & {
        readonly execute?: (...args: any[]) => unknown;
      })
    | WebSearchToolDefinition,
): HarnessToolDefinition {
  if (isWebSearchToolDefinition(def)) {
    if (!isBrandedWebSearchTool(def)) {
      throw new Error(`Harness tool "${name}" must be created with webSearch().`);
    }
    const selection: WebSearchSelection = {
      ...(def.fallback !== undefined && { fallback: def.fallback }),
      provider: def.provider,
      ...(def.providerOptions !== undefined && { providerOptions: def.providerOptions }),
    };
    return webSearchHarnessToolDefinition(name, selection, {
      version: declarationVersionFor({
        description: WEB_SEARCH_TOOL_DESCRIPTION,
        inputSchema: JSON.parse(JSON.stringify({ fallback: null, ...selection })) as JsonValue,
        name,
      }),
    });
  }
  const inputSchema = serializeInputSchema(def.inputSchema) ?? null;
  const outputSchema = toOutputSchema(def.outputSchema);
  const reg = registrationOf(def);
  const workflowProgram =
    programOf(reg) ??
    (def as { readonly workflowProgram?: HarnessToolDefinition["workflowProgram"] })
      .workflowProgram;
  const execute = workflowProgram?.tools === true ? undefined : def.execute;
  const fail = (msg: string) => () => {
    throw new Error(`Tool "${name}" ${msg}`);
  };
  const deny = (what: string) => fail(`requested ${what} without a host.`);
  const out: Record<PropertyKey, unknown> & {
    -readonly [K in keyof HarnessToolDefinition]?: HarnessToolDefinition[K];
  } = {
    description: def.description,
    inputSchema: toInputSchema(def.inputSchema),
    name,
    version: declarationVersionFor({ description: def.description, inputSchema, name }),
  };
  for (const k of [
    "agentApprovalIncluded",
    "approval",
    "availableInSubagents",
    "behavior",
    "deferred",
    "endsTurn",
    "frameworkAction",
    "label",
    "skillLoad",
    "toModelOutput",
  ] as const) {
    const v = (def as Record<string, unknown>)[k];
    if (v !== undefined) (out as Record<PropertyKey, unknown>)[k] = v;
  }
  if (outputSchema !== undefined) out.outputSchema = outputSchema;
  const get = (k: symbol) => Reflect.get(def, k);
  if (get(FRAMEWORK_TOOL) === true) out.frameworkTool = true;
  if (isInteractionOnly(def) || isInteractionOnly(def.execute)) out.interactionOnly = true;
  if (reg !== undefined) {
    out[TOOL_REGISTRATION] = reg;
    out.registration = reg;
  }
  if (workflowProgram !== undefined) out.workflowProgram = workflowProgram;
  if (execute !== undefined) {
    out.execute = (
      toolInput: unknown,
      options: Parameters<NonNullable<HarnessToolDefinition["execute"]>>[1],
    ) => {
      const base = buildBaseToolContext({ options, toolName: name });
      const store = options.ctx;
      let settled = false;
      const emitData =
        store === undefined
          ? deny("custom data emission")
          : (kind: string, value: JsonValue, emitOptions?: EmitDataOptions) => {
              if (settled) {
                fail(
                  "called ctx.emitData() after its execution settled. Await the work that calls it before returning.",
                )();
              }
              if (emitOptions?.scope === "turn" && base.session.turn?.id === undefined) {
                fail(
                  'called ctx.emitData() with { scope: "turn" } while no turn is active. Omit scope or pass { scope: "session" }.',
                )();
              }
              const turnId = emitOptions?.scope === "session" ? undefined : base.session.turn?.id;
              const data = validateCustomDataPayload(kind, value, emitOptions);
              const pending = store.get(PendingDataPublicationsKey) ?? [];
              pending.push({
                data,
                ...(turnId !== undefined && { scope: { turnId } }),
              });
              store.setVirtualContext(PendingDataPublicationsKey, pending);
            };
      const toolAuth = hostOf(store).auth?.authorization?.createToolAuth?.({
        ...(options.approval !== undefined && { responder: options.approval.responder }),
        scope: name,
      });
      const toolChannel = store?.get(ToolChannelKey);
      const invoke = () =>
        execute(toolInput, {
          ...base,
          ...(toolAuth?.approval !== undefined && { approval: toolAuth.approval }),
          channel: toolChannel?.channel ?? { kind: "unknown", metadata: {} },
          emitData,
          getToken: toolAuth?.getToken ?? (async () => deny("OAuth token")()),
          messages: options.messages,
          requireAuth: toolAuth?.requireAuth ?? deny("OAuth authorization"),
          to: toolChannel?.to ?? deny("channel messaging"),
        } as ToolContext);
      const result = toolAuth?.run ? toolAuth.run(invoke) : invoke();
      if (typeof (result as AsyncIterable<unknown> | null)?.[Symbol.asyncIterator] === "function") {
        return (async function* () {
          try {
            yield* result as AsyncIterable<unknown>;
          } finally {
            settled = true;
          }
        })();
      }
      if (result instanceof Promise) return result.finally(() => ((settled = true), undefined));
      settled = true;
      return result;
    };
  }
  return out as HarnessToolDefinition;
}
