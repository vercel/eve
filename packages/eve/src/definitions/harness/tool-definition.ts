import { buildBaseToolContext } from "#context/build-base-tool-context.js";
import { hostOf } from "#context/core-host.js";
import { PendingDataPublicationsKey } from "#context/bare-keys.js";
import { declarationVersionFor } from "#definitions/memo-version.js";
import {
  FRAMEWORK_TOOL,
  programOf,
  registrationOf,
  TOOL_REGISTRATION,
} from "#execution/core/tool-registration.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import type { EmitDataOptions } from "#protocol/session-events/families/data.js";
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
  serializeInputSchema,
  toInputSchema,
  toOutputSchema,
  UNSPECIFIED_INPUT_SCHEMA,
} from "#tools/schema.js";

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
    "deferred",
    "endsTurn",
    "frameworkAction",
    "label",
    "promotesToTask",
    "skillLoad",
    "toModelOutput",
  ] as const) {
    const v = (def as Record<string, unknown>)[k];
    if (v !== undefined) (out as Record<PropertyKey, unknown>)[k] = v;
  }
  if (outputSchema !== undefined) out.outputSchema = outputSchema;
  const get = (k: symbol) => Reflect.get(def, k);
  if (get(FRAMEWORK_TOOL) === true) out.frameworkTool = true;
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
