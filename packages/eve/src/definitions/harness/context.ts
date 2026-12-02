import type { ModelMessage } from "ai";

import type { ContextContainer } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import {
  orderedSections,
  section,
  type Section,
  type ToolEntry,
  type ToolTable,
} from "#definitions/definition.js";
import { sessionFrameOf } from "#definitions/frame.js";
import { digestOf } from "#definitions/state.js";
import { contributeTools } from "#definitions/tools.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { type HarnessModelMessage, turnAnchorOf } from "#harness/messages.js";
import { currentView } from "#harness/session-machine/current.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import type { HarnessContext, HarnessTool, HarnessTools } from "#shared/harness-definition.js";
import { isBrandedToolEntry } from "#tools/dynamic.js";

export interface HarnessWhere {
  readonly history: readonly ModelMessage[];
  readonly view?: SessionView;
  readonly tools: () => Promise<ToolTable>;
  readonly system: () => Promise<readonly Section[]>;
}

export function harnessContext(container: ContextReader, where: HarnessWhere): HarnessContext {
  const tables = where.view ?? currentView(container);
  const frame = sessionFrameOf(container, { view: tables });
  const turnId = frame.turn?.status === "settled" ? undefined : frame.turn?.id;
  return {
    ...frame,
    harness: {
      instructions: async () => partsOf(await where.system()),
      tools: async () => toPublicTools(await where.tools()),
    },
    history: where.history,
    input: turnId === undefined ? "" : inputOf(turnId, where.history, frame.turn?.input ?? []),
  };
}

function inputOf(
  turnId: string,
  history: readonly ModelMessage[],
  parts: readonly { readonly kind: string; readonly text?: string }[],
): string {
  const messages = history.filter(
    (message) =>
      message.role === "user" &&
      (message as { readonly kind?: string }).kind === "user" &&
      turnAnchorOf(message as HarnessModelMessage) === turnId,
  );
  if (messages.length > 0) return messages.map(textOf).join("\n");
  return parts.flatMap((part) => (part.kind === "text" ? [part.text ?? ""] : [])).join("\n");
}

function textOf(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

export function toPublicTools(table: ToolTable): Record<string, HarnessTool> {
  const tools: Record<string, HarnessTool> = {};
  for (const [name, entry] of table.entries) {
    tools[name] = {
      deferred: entry.definition.deferred === true,
      description: entry.definition.description,
      name,
    };
  }
  for (const connection of table.connections) {
    if (connection.connectionName in tools) continue;
    tools[connection.connectionName] = {
      deferred: true,
      description: connection.description ?? "",
      name: connection.connectionName,
    };
  }
  return tools;
}

export function fromPublicTools(
  table: ToolTable,
  tools: HarnessTools,
  label: string,
  container: ContextContainer,
): ToolTable {
  const entries = new Map<string, ToolEntry>();
  const connections: ResolvedConnectionDefinition[] = [];
  const connectionsByName = new Map(
    table.connections.map((connection) => [connection.connectionName, connection]),
  );
  for (const [name, tool] of Object.entries(tools)) {
    if (isBrandedToolEntry(tool)) {
      if (table.entries.has(name) || connectionsByName.has(name)) {
        throw new Error(
          `"${label}" added a tool "${name}" that collides with a tool from the layers below. Rename the new tool or keep the existing entry from below().`,
        );
      }
      const contributed = contributeTools(
        { logicalPath: label, slug: name },
        { [name]: tool },
        container,
      );
      const declarations = Array.isArray(contributed.value) ? contributed.value : [];
      const built = (contributed.live as readonly HarnessToolDefinition[] | undefined) ?? [];
      for (const [index, definition] of built.entries()) {
        entries.set(definition.name, {
          definition: { ...definition, version: digestOf(declarations[index] ?? null) },
          source: label,
        });
      }
      continue;
    }
    const existing = tool as HarnessTool;
    const entry = table.entries.get(name);
    if (entry !== undefined && existing.name === name) {
      const descriptionChanged = existing.description !== entry.definition.description;
      const deferredChanged = existing.deferred !== (entry.definition.deferred === true);
      entries.set(
        name,
        !descriptionChanged && !deferredChanged
          ? entry
          : {
              ...entry,
              definition: {
                ...entry.definition,
                deferred: existing.deferred,
                description: existing.description,
                ...(descriptionChanged && {
                  version: digestOf({
                    base: entry.definition.version ?? null,
                    description: existing.description,
                  }),
                }),
              },
            },
      );
      continue;
    }
    const connection = connectionsByName.get(name);
    if (connection !== undefined && existing.name === name) {
      connections.push(
        existing.description === (connection.description ?? "")
          ? connection
          : { ...connection, description: existing.description },
      );
      continue;
    }
    throw new Error(
      `"${label}" offered a tool "${existing.name}" the layers below don't have. Pass a defineTool() definition to add a new tool.`,
    );
  }
  return { ...table, connections, entries };
}

export function partsOf(sections: readonly Section[]): readonly string[] {
  return orderedSections(sections)
    .map((entry) => entry.text)
    .filter((text) => text !== "");
}

export function sectionsOf(
  below: readonly Section[],
  parts: readonly string[],
  label: string,
): readonly Section[] {
  const ordered = orderedSections(below);
  const byText = new Map<string, Section[]>();
  for (const entry of ordered) {
    const queue = byText.get(entry.text) ?? [];
    queue.push(entry);
    byText.set(entry.text, queue);
  }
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
