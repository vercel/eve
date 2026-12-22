import type {
  AgentExperimentalDefinition,
  PublicAgentDefinition,
  PublicAgentStaticModelDefinition,
} from "#shared/agent-definition.js";
import type { ExactDefinition } from "#definitions/authoring/exact.js";
import type { RemoteAgentDefinition } from "#definitions/authoring/remote-agent.js";
import {
  defineDynamic as defineDynamicBase,
  type DynamicContext,
  type DynamicModelContext,
  type DynamicSentinel,
} from "#dynamic/definition.js";

/**
 * Cross-instance brand stamped by {@link defineAgent}. The compiler rejects an `agent.ts` export
 * without it, so a plain object can't pass for an agent definition. `Symbol.for` lets the
 * compiler's module copy and the author's import share the key; a symbol key stays out of the
 * `Object.keys`-based shape validators.
 */
const DEFINED_AGENT: unique symbol = Symbol.for("eve.defined-agent");

export type {
  AgentModelOptionsDefinition,
  AgentReasoningDefinition,
  AgentBuildDefinition,
  AgentExperimentalDefinition,
  AgentLimitsDefinition,
  SessionUsageLimit,
  PublicAgentModelSelectionDefinition as AgentModelSelectionDefinition,
  AgentWorkflowDefinition,
  AgentWorkflowRetentionDefinition,
  AgentWorkflowVmDefinition,
  AgentWorkflowWorldDefinition,
  PublicAgentModelDefinition as AgentModelDefinition,
  PublicAgentStaticModelDefinition as AgentStaticModelDefinition,
  PublicAgentCompactionDefinition as AgentCompactionDefinition,
} from "#shared/agent-definition.js";

/**
 * Additive public agent configuration authored in `agent.ts`.
 *
 * The compiler derives identity at compile time from `manifest.agentId` (the
 * package name or app-root basename), so do not author a `name` field.
 *
 * Declare authentication and network policies on the channel that handles the
 * inbound request, not here. See `eve/channels/auth` for the verifier helpers a
 * channel uses to gate its `fetch` handler.
 */
export type AgentDefinition = PublicAgentDefinition;

/** Literal-preserving value returned by {@link defineAgent}, carrying its brand. */
export type DefinedAgent<TAgent extends object = AgentDefinition> = TAgent & {
  readonly [DEFINED_AGENT]: true;
};

type HasWorkflow<T> = "workflow" extends keyof T
  ? [Exclude<T["workflow"], undefined>] extends [never]
    ? false
    : true
  : false;

type NamedExperimental<T> =
  HasWorkflow<NonNullable<T>> extends true
    ? AgentExperimentalDefinition
    : Omit<AgentExperimentalDefinition, "workflow"> & { readonly workflow?: never };

/**
 * `TAgent` with its `experimental` field typed as {@link AgentExperimentalDefinition}, so a
 * declaration file for `export default defineAgent({ ...base, experimental: { ...base.experimental } })`
 * names that exported type and not the types of its members.
 */
type WithNamedExperimental<TAgent extends object> = "experimental" extends keyof TAgent
  ? {
      [K in keyof TAgent as K extends "experimental" ? never : K]: TAgent[K];
    } & (TAgent extends { readonly experimental: infer E }
      ? {
          readonly experimental:
            | (E extends undefined ? never : NamedExperimental<E>)
            | Extract<E, undefined>;
        }
      : TAgent extends { readonly experimental?: infer E }
        ? { readonly experimental?: NamedExperimental<E> }
        : { readonly experimental?: AgentExperimentalDefinition })
  : TAgent;

/**
 * Agent configuration returned by a dynamic subagent resolver: `defineAgent({ description, model })`.
 * The description tells the parent agent when to delegate.
 */
export type DynamicLocalSubagentDefinition = DefinedAgent<
  Extract<AgentDefinition, { readonly model: PublicAgentStaticModelDefinition }> & {
    readonly approval?: never;
    readonly build?: never;
    readonly defaultTools?: never;
    readonly description: string;
    readonly experimental?: Omit<AgentExperimentalDefinition, "workflow"> & {
      readonly workflow?: never;
    };
    readonly limits?: { readonly sessionUsage?: never };
  }
>;

/** Definition a dynamic subagent resolver may select at runtime. */
export type DynamicSubagentDefinition = DynamicLocalSubagentDefinition | RemoteAgentDefinition;

/** What a dynamic subagent resolves to: the subagent, or `null` to omit it. */
export type DynamicSubagentResult = DynamicSubagentDefinition | null;

type DynamicResolver<TResult, TContext> = (ctx: TContext) => TResult | Promise<TResult>;
type CheckedDynamicResult<TResult> =
  | DynamicSubagentResult
  | Exclude<TResult, object>
  | (TResult & object & { readonly [DEFINED_AGENT]?: never });

/**
 * Defines a value that depends on the session; see `defineDynamic` from `eve/tools` and the other
 * folders' entry points. In `agent.ts` it makes the `model` field dynamic, and its function can't
 * read `ctx.model`. In `subagents/<name>/agent.ts` it makes the whole subagent dynamic: its
 * function returns `defineAgent({ description, model })`, a remote agent, or `null` to omit it.
 *
 * ```ts
 * export default defineDynamic((ctx) =>
 *   ctx.session.auth.current?.attributes.plan === "enterprise"
 *     ? defineAgent({ description: "Analyze financial data.", model: ctx.model.id })
 *     : null,
 * );
 * ```
 */
export const defineDynamic: <TResult, TContext extends DynamicModelContext = DynamicContext>(
  fn: DynamicResolver<CheckedDynamicResult<TResult>, TContext> & DynamicResolver<TResult, TContext>,
) => DynamicSentinel<TResult, TContext> = defineDynamicBase;

/**
 * Defines the agent configuration authored in `agent.ts`. Returns the same object, preserving its
 * literal type, stamped with the brand the compiler requires: a plain object export is rejected.
 *
 * TypeScript checks the argument against {@link AgentDefinition}: any key outside
 * that shape is a compile error. The compiler derives identity (the agent name)
 * at compile time from `manifest.agentId` (the package name or app-root
 * basename), so do not author a `name` field.
 */
export function defineAgent<TAgent extends AgentDefinition>(
  definition: ExactDefinition<TAgent, AgentDefinition>,
): DefinedAgent<WithNamedExperimental<TAgent>>;
export function defineAgent(definition: AgentDefinition): DefinedAgent {
  Object.defineProperty(definition, DEFINED_AGENT, { configurable: true, value: true });
  return definition as DefinedAgent;
}

export function isDefinedAgent(value: unknown): value is DefinedAgent {
  return typeof value === "object" && value !== null && Reflect.get(value, DEFINED_AGENT) === true;
}
