import type { ModelMessage } from "ai";

import { contextStorage } from "#context/container.js";
import { hostOf } from "#context/core-host.js";
import type { ContextReader } from "#context/key.js";
import { sessionFrameOf } from "#definitions/frame.js";
import { overrideDeclarationVersion } from "#definitions/memo-version.js";
import { FRAMEWORK_TOOL } from "#execution/core/tool-registration.js";
import { fromAiSdkMessages } from "#execution/model-port/message-codec.js";
import { isRootOnlyTool, type HarnessToolDefinition } from "#harness/execute-tool.js";
import { appliedSession, currentView, enteredView } from "#harness/session-machine/current.js";
import type { BackgroundTasksPort, HarnessSession } from "#harness/types.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { eveModelMessageText } from "#shared/eve-message.js";
import type { JsonObject } from "#shared/json.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import {
  isBrandedTool,
  normalizeInstructionsInput,
  type HarnessContext,
  type HarnessModelSnapshot,
  type HarnessObserverContext,
  type HarnessTasksSnapshot,
  type HarnessTool,
  type InstructionBlock,
  type InstructionsInput,
} from "#shared/harness-definition.js";
import type { ToolDefinition } from "#tools/definition.js";
import { defineJsonSchema } from "#tools/schema.js";
import type { Section, ToolEntry, ToolTable } from "./stack.js";

export { coreToolDefinition, webSearchHarnessToolDefinition } from "./tool-definition.js";

const REPLY_TOOL_DESCRIPTION =
  "Reply with your final answer in the required structure by calling this tool. Call it when you are done, as your final step; do not answer in prose.";

const activeStore = () => contextStorage.getStore();

export function structuredReplyTool(
  schema: JsonObject,
  options?: {
    readonly backgroundTasks?: BackgroundTasksPort;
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
      const port = options?.backgroundTasks ?? hostOf(ctx).host?.backgroundTasks;
      const working = session?.state && port?.workingTaskIds(session as HarnessSession);
      if (working?.length) throw new Error(port!.workingError(working));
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
  readonly backgroundTasks?: BackgroundTasksPort;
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
    readonly backgroundTasks?: BackgroundTasksPort;
    readonly finalReplyOnly?: boolean;
    readonly session?: Pick<HarnessSession, "state">;
    readonly view?: SessionView;
  },
): HarnessTasksSnapshot | undefined {
  if (container === undefined) return undefined;
  const session = options?.session ?? appliedSession<HarnessSession>(container);
  if (session === undefined) return undefined;
  return (options?.backgroundTasks ?? hostOf(container).host?.backgroundTasks)?.snapshot?.(
    session,
    options?.view ?? enteredView(container),
    { finalReplyOnly: options?.finalReplyOnly },
  );
}

export function harnessObserverContext(
  container: ContextReader,
  where: Pick<
    HarnessWhere,
    | "backgroundTasks"
    | "finalReplyOnly"
    | "history"
    | "outputSchema"
    | "session"
    | "sessionId"
    | "tasks"
    | "view"
  >,
): HarnessObserverContext {
  const view = where.view ?? currentView(container);
  const frame = sessionFrameOf(container, {
    outputSchema: where.outputSchema,
    sessionId: where.sessionId,
    view,
  });
  const history: readonly EveModelMessage[] = fromAiSdkMessages(where.history);
  const turnId = frame.turn?.status === "settled" ? undefined : frame.turn?.id;
  const userMsgs =
    turnId === undefined
      ? []
      : history.filter(
          (m) => m.role === "user" && m.kind === "user" && m.metadata?.["eve.turn"] === turnId,
        );
  const input =
    turnId === undefined
      ? ""
      : userMsgs.length > 0
        ? userMsgs.map(eveModelMessageText).join("\n")
        : (frame.turn?.input ?? [])
            .flatMap((p) => (p.kind === "text" ? [p.text ?? ""] : []))
            .join("\n");
  const tasks =
    where.tasks ??
    tasksSnapshotOf(container, {
      backgroundTasks: where.backgroundTasks,
      finalReplyOnly: where.finalReplyOnly,
      session: where.session,
      view,
    });
  return {
    ...frame,
    history,
    input,
    ...(tasks !== undefined && { tasks }),
  };
}

export function harnessContext(container: ContextReader, where: HarnessWhere): HarnessContext {
  return {
    ...harnessObserverContext(container, where),
    instructions: where.instructions ?? [],
    model: where.model,
    tools: where.tools ?? {},
  };
}

function definitionStartsTasks(definition: HarnessToolDefinition): boolean {
  if (definition.promotesToTask === true) return true;
  const handling = definition.behavior?.handling;
  if (handling?.kind !== "dispatch") return false;
  return handling.target.kind !== "workflow-tool-call" || handling.target.entryPoint !== "execute";
}

export function toPublicTool(name: string, { definition, source }: ToolEntry): HarnessTool {
  const src = source ?? definition.source;
  return {
    description: definition.description,
    name,
    ...(src !== undefined && { source: src }),
    ...(definitionStartsTasks(definition) && { startsTasks: true }),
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
