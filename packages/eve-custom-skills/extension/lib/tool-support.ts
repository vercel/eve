import type { ConversationContext, SessionAuthContext, SessionInfo } from "eve/context";
import {
  steered,
  type ApprovalConfiguration,
  type ApprovalContext,
  type ApprovalStatus,
} from "eve/tools/approval";
import { z } from "zod";

import { defaultSkillApproval, defaultSkillResponse, skillApproval } from "./approval.ts";
import { SkillChangeRefusedError, SkillLifecycleError } from "./errors.ts";
import type { SkillChangePlan, SkillLifecycle } from "./lifecycle.ts";
import { requireSkillLifecycle, scopeContext, skillConfig, skillScopes } from "./runtime.ts";
import { requireScope, scopeFor, skillAuthor } from "./scopes.ts";
import {
  SKILL_APPLICATION_MODES,
  type SkillChangeDetail,
  type SkillChangeEvent,
  type SkillScope,
} from "./types.ts";
import { INPUT_CEILINGS } from "./validation.ts";

export const scopeField = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Which skill scope to act on, as `list` names it. Omit for the caller's personal skills. Use 'channel' for skills shared with everyone in the current channel or group chat.",
  );

export const nameField = z
  .string()
  .min(1)
  .max(INPUT_CEILINGS.name)
  .describe("The bare skill name, as listed, without any load prefix.");

export const versionField = z.number().int().positive();

export const idField = z
  .string()
  .min(1)
  .max(200)
  .describe(
    "The skill's `id`, as `list`, `read`, or `create` returned it. It pins the change to that skill, so a skill deleted and recreated under the same name isn't changed by mistake.",
  );

export function requireSkillId(name: string, actual: string, expected: string): void {
  if (actual !== expected) {
    throw new SkillChangeRefusedError(
      `Skill "${name}" was replaced since its id ${expected} was read; it is now ${actual}. List the skills again before changing it.`,
    );
  }
}

export const modeField = z
  .enum(SKILL_APPLICATION_MODES)
  .describe(
    "'always' injects the skill on every turn (personas, writing preferences). 'on-demand' advertises it in the prompt for loading when relevant (task procedures). 'deferred' keeps it out of the prompt until a skill search finds it (rarely needed procedures).",
  );

export interface SkillCallContext {
  readonly session: Pick<SessionInfo, "id" | "auth" | "turn" | "parent">;
  readonly conversation?: ConversationContext;
}

type Failure = { success: false; error: string };

export const NEXT_TURN = "It takes effect from the next message, not in the current turn.";

export function loadName(scope: SkillScope, name: string): string {
  return scope.loadPrefix ? `${scope.loadPrefix}_${name}` : name;
}

export async function scopesFor(ctx: SkillCallContext): Promise<readonly SkillScope[]> {
  return skillScopes(scopeContext(ctx, ctx.session.turn));
}

function toFailure(error: unknown, failure: string): Failure {
  if (error instanceof SkillLifecycleError) return { success: false, error: error.message };
  console.error("[custom-skills] tool failed", error);
  return { success: false, error: failure };
}

const whenSteered = steered();

export async function steeredPersonalScopeApproval(
  ctx: ApprovalContext<{ readonly scope?: string }>,
): Promise<ApprovalStatus> {
  if ((ctx.session.auth.steeredBy ?? []).length === 0) return "not-applicable";
  const scopes = await scopesFor(ctx);
  const scope = scopeFor(scopes, ctx.toolInput?.scope);
  if (scope === undefined || scope.shared) return "not-applicable";
  return whenSteered(ctx) ?? "not-applicable";
}

export async function withSkillScope<T extends object>(
  ctx: SkillCallContext,
  requested: string | undefined,
  failure: string,
  operation: (skills: SkillLifecycle, scope: SkillScope) => Promise<T>,
): Promise<(T & { success: true; scope: string }) | Failure> {
  try {
    const scope = requireScope(await scopesFor(ctx), requested);
    const result = await operation(requireSkillLifecycle(), scope);
    return { success: true, scope: scope.name, ...result };
  } catch (error) {
    return toFailure(error, failure);
  }
}

export interface PlanInput {
  readonly skills: SkillLifecycle;
  readonly scope: SkillScope;
  readonly scopes: readonly SkillScope[];
}

export interface ChangeResult<T> {
  readonly output: T;
  readonly change?: SkillChangeDetail;
}

export function skillChange<
  TInput extends { readonly scope?: string },
  TResult,
  TOutput extends object,
>(input: {
  readonly failure: string;
  readonly fallbackCard: (input: TInput) => string;
  readonly plan: (input: TInput, context: PlanInput) => Promise<SkillChangePlan<TResult>>;
  readonly format: (
    result: TResult,
    context: { readonly scope: SkillScope; readonly scopes: readonly SkillScope[] },
  ) => ChangeResult<TOutput>;
}): {
  approval: ApprovalConfiguration<TInput>;
  execute: (
    toolInput: TInput,
    ctx: SkillCallContext & {
      readonly callId: string;
      readonly approval?: { readonly responder: SessionAuthContext };
    },
  ) => Promise<(TOutput & { success: true; scope: string }) | Failure>;
} {
  const plan = async (ctx: SkillCallContext, toolInput: TInput) => {
    const skills = requireSkillLifecycle();
    const scopes = await scopesFor(ctx);
    const scope = requireScope(scopes, toolInput.scope);
    if (scope.readOnly) {
      throw new SkillChangeRefusedError(
        `The ${scope.name} skill scope is read-only here; its skills can be listed and loaded but not changed.`,
      );
    }
    const planned = await input.plan(toolInput, { skills, scope, scopes });
    return {
      plan: planned,
      scope,
      scopes,
      request: {
        action: planned.action,
        scope,
        caller: ctx.session.auth.current,
        changesLive: planned.changesLive,
        targets: planned.targets,
      },
    };
  };
  const rule = () => skillConfig().approval.request ?? defaultSkillApproval;

  return {
    approval: skillApproval<TInput, SkillChangePlan<TResult>>({
      plan,
      rule,
      response: () => skillConfig().approval.response ?? defaultSkillResponse,
      fallbackCard: input.fallbackCard,
    }),
    async execute(toolInput, ctx) {
      try {
        const planned = await plan(ctx, toolInput);
        const decision = await rule()(planned.request);
        if (typeof decision === "object") throw new SkillChangeRefusedError(decision.deny);
        const approved = decision === "allow" || ctx.approval !== undefined;
        if (planned.plan.action !== "create" && !approved) {
          throw new SkillChangeRefusedError(
            "This change needs approval now, because the skill changed since the call was planned. Call the tool again.",
          );
        }
        const result = await planned.plan.commit({
          approved,
          savedBy: skillAuthor(ctx.session.auth.current),
          idempotencyKey: `${ctx.session.id}:${ctx.callId}`,
        });
        const { output, change } = input.format(result, {
          scope: planned.scope,
          scopes: planned.scopes,
        });
        if (change) await emit({ ...change, ...changeBase(planned.scope, ctx) });
        return { success: true, scope: planned.scope.name, ...output };
      } catch (error) {
        return toFailure(error, input.failure);
      }
    },
  };
}

function changeBase(
  scope: SkillScope,
  ctx: SkillCallContext & { readonly approval?: { readonly responder: SessionAuthContext } },
) {
  return {
    scope,
    actor: ctx.session.auth.current,
    sessionId: ctx.session.id,
    ...(ctx.approval !== undefined && { approvedBy: stripResponder(ctx.approval.responder) }),
  };
}

function stripResponder(responder: SessionAuthContext): SessionAuthContext {
  const { getToken: _getToken, ...identity } = responder as SessionAuthContext & {
    getToken?: unknown;
  };
  return identity;
}

async function emit(event: SkillChangeEvent): Promise<void> {
  try {
    await skillConfig().onChange?.(event);
  } catch (error) {
    console.error("[custom-skills] onChange failed", error);
  }
}
