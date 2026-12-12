import type { ModelMessage } from "ai";

import { buildBaseToolContext } from "#context/build-base-tool-context.js";
import { contextStorage } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import { PendingDataPublicationsKey } from "#context/keys.js";
import { sessionFrameOf } from "#definitions/frame.js";
import { declarationVersionFor, overrideDeclarationVersion } from "#definitions/memo-version.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { type HarnessModelMessage, turnAnchorOf } from "#harness/messages.js";
import { currentView } from "#harness/session-machine/current.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import type { EmitDataOptions } from "#protocol/session-events/families/data.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import type { HarnessContext, HarnessTool, HarnessTools } from "#shared/harness-definition.js";
import type { ToolContext, ToolDefinition } from "#tools/definition.js";
import { serializeInputSchema, toInputSchema, toOutputSchema } from "#tools/schema.js";
import { orderedSections, section, type Section, type ToolEntry, type ToolTable } from "./stack.js";

const TOOL_BRAND = Symbol.for("eve:tool-brand");

export type HarnessWhere = {
  readonly history: readonly ModelMessage[];
  readonly view?: SessionView;
  readonly tools: () => Promise<ToolTable>;
  readonly system: () => Promise<readonly Section[]>;
};

export function harnessContext(container: ContextReader, where: HarnessWhere): HarnessContext {
  const frame = sessionFrameOf(container, { view: where.view ?? currentView(container) });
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
    harness: {
      instructions: async () => partsOf(await where.system()),
      tools: async () => toPublicTools(await where.tools()),
    },
    history: where.history,
    input,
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

export function fromPublicTools(table: ToolTable, tools: HarnessTools, label: string): ToolTable {
  const entries = new Map<string, ToolEntry>();
  const connections: ResolvedConnectionDefinition[] = [];
  const byConn = new Map(table.connections.map((c) => [c.connectionName, c]));
  for (const [name, tool] of Object.entries(tools)) {
    if (tool === undefined) continue;
    if (typeof tool !== "object" || tool === null) {
      throw new Error(
        `"${label}" returned an invalid tool entry for "${name}". Pass a tool from below() or a defineTool() definition.`,
      );
    }
    if ((tool as Record<symbol, unknown>)[TOOL_BRAND] === true) {
      if (table.entries.has(name) || byConn.has(name)) {
        throw new Error(
          `"${label}" added a tool "${name}" that collides with a tool from the layers below. Rename the new tool or keep the existing entry from below().`,
        );
      }
      entries.set(name, {
        definition: coreToolDefinition(name, tool as ToolDefinition<any, any>),
        source: label,
      });
      continue;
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
      `"${label}" offered a tool "${existing.name}" the layers below don't have. Pass a defineTool() definition to add a new tool.`,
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
const BUILTIN_DURABLE_ON_STEER = Symbol.for("eve:builtin-durable-on-steer");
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
  const durableOnSteer = Reflect.get(def, BUILTIN_DURABLE_ON_STEER);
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
      execute: (toolInput, options) => {
        const base = buildBaseToolContext({ options, toolName: name });
        const store = contextStorage.getStore();
        let settled = false;
        const emitData =
          store === undefined
            ? deny("custom data emission")
            : (kind: string, value: JsonValue, emitOptions?: EmitDataOptions) => {
                if (settled) {
                  throw new Error(
                    `Tool "${name}" called ctx.emitData() after its execution settled. Await the work that calls it before returning.`,
                  );
                }
                if (emitOptions?.scope === "turn" && base.session.turn?.id === undefined) {
                  throw new Error(
                    `Tool "${name}" called ctx.emitData() with { scope: "turn" } while no turn is active. Omit scope or pass { scope: "session" }.`,
                  );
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
        const result = execute(toolInput, {
          ...base,
          channel: { kind: "unknown", metadata: {} },
          emitData,
          getToken: async () => deny("OAuth token")(),
          messages: options.messages,
          requireAuth: deny("OAuth authorization"),
          to: deny("channel messaging"),
        } as ToolContext);
        if (
          result !== null &&
          typeof result === "object" &&
          Symbol.asyncIterator in result &&
          typeof (result as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"
        ) {
          const iterable = result as AsyncIterable<unknown>;
          return (async function* () {
            try {
              yield* iterable;
            } finally {
              settled = true;
            }
          })();
        }
        if (!(result instanceof Promise)) {
          settled = true;
          return result;
        }
        return result.finally(() => {
          settled = true;
        });
      },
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
    ...(typeof durableOnSteer === "string" && { [BUILTIN_DURABLE_ON_STEER]: durableOnSteer }),
    version: declarationVersionFor({ description: def.description, inputSchema, name }),
  };
}
