import type { ModelMessage } from "ai";

import { buildBaseToolContext } from "#context/build-base-tool-context.js";
import type { ContextReader } from "#context/key.js";
import { sessionFrameOf } from "#definitions/frame.js";
import { declarationVersionFor, overrideDeclarationVersion } from "#definitions/memo-version.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { type HarnessModelMessage, turnAnchorOf } from "#harness/messages.js";
import { currentView } from "#harness/session-machine/current.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import type {
  HarnessContext,
  HarnessModelSnapshot,
  HarnessObserverContext,
  HarnessTool,
} from "#shared/harness-definition.js";
import type { ToolContext, ToolDefinition } from "#tools/definition.js";
import { serializeInputSchema, toInputSchema, toOutputSchema } from "#tools/schema.js";
import { orderedSections, section, type Section, type ToolEntry, type ToolTable } from "./stack.js";

const TOOL_BRAND = Symbol.for("eve:tool-brand");

export type HarnessWhere = {
  readonly history: readonly ModelMessage[];
  readonly instructions?: readonly string[];
  readonly model?: HarnessModelSnapshot;
  readonly sessionId?: string;
  readonly tools?: Readonly<Record<string, HarnessTool>>;
  readonly view?: SessionView;
};

export function harnessObserverContext(
  container: ContextReader,
  where: Pick<HarnessWhere, "history" | "sessionId" | "view">,
): HarnessObserverContext {
  const frame = sessionFrameOf(container, {
    ...(where.sessionId !== undefined && { sessionId: where.sessionId }),
    view: where.view ?? currentView(container),
  });
  const turnId = frame.turn?.status === "settled" ? undefined : frame.turn?.id;
  const userMsgs =
    turnId === undefined
      ? []
      : where.history.filter(
          (m) =>
            m.role === "user" &&
            (m as { readonly kind?: string }).kind === "user" &&
            turnAnchorOf(m as HarnessModelMessage) === turnId,
        );
  const input =
    turnId === undefined
      ? ""
      : userMsgs.length > 0
        ? userMsgs
            .map((m) =>
              typeof m.content === "string"
                ? m.content
                : m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""),
            )
            .join("\n")
        : (frame.turn?.input ?? [])
            .flatMap((p) => (p.kind === "text" ? [p.text ?? ""] : []))
            .join("\n");
  return {
    ...frame,
    history: where.history,
    input,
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

export function toPublicTools(table: ToolTable): Record<string, HarnessTool> {
  const tools: Record<string, HarnessTool> = {};
  for (const [name, { definition }] of table.entries) {
    tools[name] = {
      deferred: definition.deferred === true,
      description: definition.description,
      name,
    };
  }
  for (const { connectionName: name, description = "" } of table.connections) {
    tools[name] ??= { deferred: true, description, name };
  }
  return tools;
}

export function mergeProvidedTools(
  table: ToolTable,
  provided: ReadonlyMap<string, ToolEntry>,
  label: string,
): ToolTable {
  const entries = new Map(table.entries);
  const connections = new Set(table.connections.map((c) => c.connectionName));
  for (const [name, entry] of provided) {
    if (entries.has(name) || connections.has(name)) {
      throw new Error(
        `"${label}" provided tool "${name}" that collides with a tool from the layers below.`,
      );
    }
    entries.set(name, entry);
  }
  return { ...table, entries };
}

export function fromPublicTools(
  table: ToolTable,
  tools: Readonly<Record<string, HarnessTool>>,
  label: string,
): ToolTable {
  const entries = new Map<string, ToolEntry>();
  const connections: ResolvedConnectionDefinition[] = [];
  const byConn = new Map(table.connections.map((c) => [c.connectionName, c]));
  for (const [name, tool] of Object.entries(tools)) {
    if (tool === undefined) continue;
    if (typeof tool !== "object" || tool === null) {
      throw new Error(
        `"${label}" returned an invalid tool entry for "${name}". Pass a tool from below().`,
      );
    }
    if (
      Reflect.get(tool, TOOL_BRAND) === true ||
      typeof (tool as { readonly execute?: unknown }).execute === "function"
    ) {
      throw new Error(
        `"${label}" returned a defineTool() entry for "${name}" from dynamic tools(). Declare executable tools statically in provideTools, and use tools() only to filter, reorder, defer, or re-describe existing tools.`,
      );
    }
    const existing = tool as HarnessTool;
    const entry = table.entries.get(name);
    if (entry !== undefined && existing.name === name) {
      const descChanged = existing.description !== entry.definition.description;
      const defChanged = existing.deferred !== (entry.definition.deferred === true);
      entries.set(
        name,
        !descChanged && !defChanged
          ? entry
          : {
              ...entry,
              definition: {
                ...entry.definition,
                deferred: existing.deferred,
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
      connections.push(
        existing.description === (conn.description ?? "")
          ? conn
          : { ...conn, description: existing.description },
      );
      continue;
    }
    throw new Error(
      `"${label}" offered a tool "${existing.name}" the layers below don't have. Declare new executable tools statically in provideTools.`,
    );
  }
  return { ...table, connections, entries };
}

export const partsOf = (sections: readonly Section[]): readonly string[] =>
  orderedSections(sections)
    .map((e) => e.text)
    .filter((t) => t !== "");

export function sectionsOf(
  below: readonly Section[],
  parts: readonly string[],
  label: string,
): readonly Section[] {
  const ordered = orderedSections(below);
  const byText = new Map<string, Section[]>();
  for (const e of ordered)
    (byText.get(e.text) ?? (byText.set(e.text, []), byText.get(e.text)!)).push(e);
  return parts.map((text, index) => {
    const reused = byText.get(text)?.shift();
    if (reused !== undefined) return { ...reused, order: index };
    const slot = ordered[index];
    if (slot !== undefined && slot.part === "own" && !parts.includes(slot.text)) {
      return section(slot.key, text, { order: index, part: "own" });
    }
    return section(label, text, { order: index, part: "base" });
  });
}

const BUILTIN_DURABLE_BODY = Symbol.for("eve:builtin-durable-body");
const BUILTIN_DURABLE_TOOL = Symbol.for("eve:builtin-durable-tool");

export function coreToolDefinition(
  name: string,
  def: Omit<ToolDefinition<any, any>, "execute"> & {
    readonly execute?: ToolDefinition<any, any>["execute"];
  },
): HarnessToolDefinition {
  const inputSchema = serializeInputSchema(def.inputSchema) ?? null;
  const resolvedInputSchema = toInputSchema(def.inputSchema);
  const outputSchema = toOutputSchema(def.outputSchema);
  const execute = def.execute;
  const durableTool = Reflect.get(def, BUILTIN_DURABLE_TOOL);
  const durableBody = Reflect.get(def, BUILTIN_DURABLE_BODY);
  const deny = (what: string) => () => {
    throw new Error(`Tool "${name}" requested ${what} without a host.`);
  };
  return {
    ...(def.approval !== undefined && { approval: def.approval }),
    ...(def.availableInSubagents !== undefined && {
      availableInSubagents: def.availableInSubagents,
    }),
    ...(def.deferred !== undefined && { deferred: def.deferred }),
    description: def.description,
    ...(def.endsTurn !== undefined && { endsTurn: def.endsTurn }),
    ...(execute !== undefined && {
      execute: (toolInput, options) =>
        execute(toolInput, {
          ...buildBaseToolContext({ options, toolName: name }),
          channel: { kind: "unknown", metadata: {} },
          emitData: deny("custom data emission"),
          getToken: async () => deny("OAuth token")(),
          messages: options.messages,
          requireAuth: deny("OAuth authorization"),
          to: deny("channel messaging"),
        } as ToolContext),
    }),
    inputSchema: resolvedInputSchema,
    ...(def.label !== undefined && { label: def.label as HarnessToolDefinition["label"] }),
    name,
    ...(outputSchema !== undefined && { outputSchema }),
    ...(def.toModelOutput !== undefined && {
      toModelOutput: def.toModelOutput as HarnessToolDefinition["toModelOutput"],
    }),
    ...(durableTool === true && { [BUILTIN_DURABLE_TOOL]: true }),
    ...(typeof durableBody === "function" && { [BUILTIN_DURABLE_BODY]: durableBody }),
    version: declarationVersionFor({ description: def.description, inputSchema, name }),
  };
}
