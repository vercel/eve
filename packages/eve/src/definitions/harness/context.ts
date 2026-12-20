import type { ModelMessage } from "ai";

import { buildBaseToolContext } from "#context/build-base-tool-context.js";
import { contextStorage } from "#context/container.js";
import { coreHost } from "#context/core-host.js";
import type { ContextReader } from "#context/key.js";
import { PendingDataPublicationsKey } from "#context/keys.js";
import { sessionFrameOf } from "#definitions/frame.js";
import { declarationVersionFor, overrideDeclarationVersion } from "#definitions/memo-version.js";
import { STACK_CONTINUATION_BUILDER } from "#execution/core/continuation-driver.js";
import { fromAiSdkMessages } from "#execution/model-port/message-codec.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { currentView } from "#harness/session-machine/current.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import type { EmitDataOptions } from "#protocol/session-events/families/data.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { eveModelMessageText } from "#shared/eve-message.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import {
  isBrandedTool,
  normalizeInstructionsInput,
  type HarnessContext,
  type HarnessModelSnapshot,
  type HarnessObserverContext,
  type HarnessTool,
  type InstructionBlock,
  type InstructionsInput,
} from "#shared/harness-definition.js";
import type { ToolContext, ToolDefinition } from "#tools/definition.js";
import { serializeInputSchema, toInputSchema, toOutputSchema } from "#tools/schema.js";
import type { Section, ToolEntry, ToolTable } from "./stack.js";

export type HarnessWhere = {
  readonly history: readonly ModelMessage[];
  readonly instructions?: readonly InstructionBlock[];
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
  return {
    ...frame,
    history,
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
  if (provided.size === 0) return table;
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
  return { ...table, catalog: undefined, entries };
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
      isBrandedTool(tool) ||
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
  return { ...table, catalog: undefined, connections, entries };
}

const isStaticPrefix = (entry: Section): boolean =>
  entry.part === "base" && entry.cacheControl !== true && entry.staticPrefix === true;

function sortSections(sections: readonly Section[]): readonly Section[] {
  const sorted = sections
    .map((entry, index) => ({ index, entry }))
    .sort((a, b) => a.entry.order - b.entry.order || a.index - b.index)
    .map(({ entry }) => entry);
  return [...sorted.filter((e) => e.part === "base"), ...sorted.filter((e) => e.part === "own")];
}

function composeFrameworkSections(sections: readonly Section[]): readonly Section[] {
  const ordered = sortSections(sections).filter((e) => e.text !== "");
  const out: Section[] = [];
  let i = 0;
  while (i < ordered.length) {
    const current = ordered[i]!;
    if (!isStaticPrefix(current)) {
      out.push(current);
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < ordered.length && isStaticPrefix(ordered[end]!)) {
      end += 1;
    }
    out.push(
      end === i + 1
        ? current
        : {
            key: current.key,
            order: current.order,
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
  for (const e of ordered)
    (byText.get(e.text) ?? (byText.set(e.text, []), byText.get(e.text)!)).push(e);
  return blocks.map(({ cacheControl, text }, index) => {
    const reused = byText.get(text)?.shift();
    if (reused !== undefined) {
      const { cacheControl: _prev, staticPrefix: _static, ...rest } = reused;
      return {
        ...rest,
        order: index,
        ...(cacheControl === true && { cacheControl: true as const }),
      };
    }
    const slot = ordered[index];
    if (slot !== undefined && slot.part === "own" && !blocks.some((b) => b.text === slot.text)) {
      return {
        ...(cacheControl === true && { cacheControl: true as const }),
        key: slot.key,
        order: index,
        part: "own" as const,
        text,
      };
    }
    return {
      ...(cacheControl === true && { cacheControl: true as const }),
      key: label,
      order: index,
      part: "base" as const,
      text,
    };
  });
}

const sym = Symbol.for;
const BUILTIN_DURABLE_BODY = sym("eve:builtin-durable-body");
const BUILTIN_DURABLE_ON_STEER = sym("eve:builtin-durable-on-steer");
const BUILTIN_DURABLE_TOOL = sym("eve:builtin-durable-tool");
const CORE_SUBAGENT_TOOL = sym("eve:core-subagent-tool");
const FRAMEWORK_TOOL = sym("eve.framework-tool");
const WORKFLOW_PROGRAM_OPTIONS = sym("eve.workflow-program-options");

export function coreToolDefinition(
  name: string,
  def: Omit<ToolDefinition<any, any>, "execute"> & {
    readonly execute?: (...args: any[]) => unknown;
  },
): HarnessToolDefinition {
  const inputSchema = serializeInputSchema(def.inputSchema) ?? null;
  const resolvedInputSchema = toInputSchema(def.inputSchema);
  const outputSchema = toOutputSchema(def.outputSchema);
  const get = (key: symbol) => Reflect.get(def, key);
  const workflowProgram =
    (get(WORKFLOW_PROGRAM_OPTIONS) as HarnessToolDefinition["workflowProgram"]) ??
    ("workflowProgram" in def
      ? (def as { readonly workflowProgram?: HarnessToolDefinition["workflowProgram"] })
          .workflowProgram
      : undefined);
  const execute = workflowProgram?.tools === true ? undefined : def.execute;
  const durableTool = get(BUILTIN_DURABLE_TOOL);
  const durableBody = get(BUILTIN_DURABLE_BODY);
  const durableOnSteer = get(BUILTIN_DURABLE_ON_STEER);
  const coreSubagentTool = get(CORE_SUBAGENT_TOOL);
  const framework = get(FRAMEWORK_TOOL) === true;
  const continuationBuilder = get(STACK_CONTINUATION_BUILDER);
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
        const toolAuth = coreHost().authorization?.createToolAuth?.({
          ...(options.approval !== undefined && { responder: options.approval.responder }),
          scope: name,
        });
        const invoke = () =>
          execute(toolInput, {
            ...base,
            ...(toolAuth?.approval !== undefined && { approval: toolAuth.approval }),
            channel: { kind: "unknown", metadata: {} },
            emitData,
            getToken: toolAuth?.getToken ?? (async () => deny("OAuth token")()),
            messages: options.messages,
            requireAuth: toolAuth?.requireAuth ?? deny("OAuth authorization"),
            to: deny("channel messaging"),
          } as ToolContext);
        const result = toolAuth?.run !== undefined ? toolAuth.run(invoke) : invoke();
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
    ...(framework && { frameworkTool: true }),
    ...(durableTool === true && { [BUILTIN_DURABLE_TOOL]: true }),
    ...(typeof durableBody === "function" && { [BUILTIN_DURABLE_BODY]: durableBody }),
    ...(typeof durableOnSteer === "string" && { [BUILTIN_DURABLE_ON_STEER]: durableOnSteer }),
    ...(coreSubagentTool === true && { [CORE_SUBAGENT_TOOL]: true }),
    ...(typeof continuationBuilder === "function" && {
      [STACK_CONTINUATION_BUILDER]: continuationBuilder,
    }),
    ...(workflowProgram !== undefined && { workflowProgram }),
    version: declarationVersionFor({ description: def.description, inputSchema, name }),
  };
}
