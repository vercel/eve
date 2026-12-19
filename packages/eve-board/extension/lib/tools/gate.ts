import { createLogger } from "eve/internal/channels";
import { defineDynamic, type DynamicContext, type DynamicToolResult } from "eve/tools";

import {
  BOARD_THREAD_SCOPED_TOOL_NAMES,
  BOARD_TOOL_NAMES,
  type BoardToolAuthorize,
  type BoardToolName,
  type BoardToolScope,
  type BoardToolsAuthorize,
  type BoardToolsAuthorizeRequest,
} from "../authorize.ts";
import { getCached, setCached } from "../client.ts";
import type { Settings } from "./shared.ts";

const log = createLogger("board.tools");
const THREAD_SCOPED_TOOLS: ReadonlySet<string> = new Set(BOARD_THREAD_SCOPED_TOOL_NAMES);
const MAX_TURN_DECISIONS = 512;

type AllowedTools = Partial<Record<BoardToolName, NormalizedDecision>>;
type TurnDecisions = {
  all?: Promise<AllowedTools>;
  byTool: Map<BoardToolName, Promise<NormalizedDecision>>;
};

const turnDecisionsByCallback = new WeakMap<
  BoardToolAuthorize | BoardToolsAuthorize,
  Map<string, TurnDecisions>
>();

export type NormalizedDecision =
  | { readonly allowed: false }
  | { readonly allowed: true; readonly scope?: BoardToolScope };

function turnDecisionsOf(
  authorizeTool: BoardToolAuthorize | BoardToolsAuthorize,
  ctx: Pick<DynamicContext, "session" | "turn">,
): TurnDecisions | null {
  const turnId = ctx.turn?.id;
  if (turnId == null) return null;
  const sessionId = (ctx.session as { readonly id?: string }).id ?? "";
  const key = `${sessionId}\0${turnId}`;
  let byTurn = turnDecisionsByCallback.get(authorizeTool);
  if (byTurn === undefined) {
    byTurn = new Map();
    turnDecisionsByCallback.set(authorizeTool, byTurn);
  }
  let decisions = getCached(byTurn, key);
  if (decisions === undefined) {
    decisions = { byTool: new Map() };
    setCached(byTurn, key, decisions, MAX_TURN_DECISIONS);
  }
  return decisions;
}

function parseScope(value: unknown): BoardToolScope | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  const { attachments, board, thread } = candidate;
  if (typeof thread !== "string" || thread.length === 0 || /\s/u.test(thread)) return null;
  if (
    board !== undefined &&
    (typeof board !== "string" || board.length === 0 || board.trim() !== board)
  ) {
    return null;
  }
  if (attachments !== undefined && typeof attachments !== "boolean") return null;
  return {
    ...(attachments !== undefined && { attachments }),
    ...(board !== undefined && { board }),
    thread,
  };
}

function normalizeDecision(tool: BoardToolName, decision: unknown): NormalizedDecision {
  if (decision === true) return { allowed: true };
  if (decision === false || decision == null) return { allowed: false };
  const scope = parseScope(decision);
  if (scope === null || !THREAD_SCOPED_TOOLS.has(tool)) return { allowed: false };
  return { allowed: true, scope };
}

function requestOf(ctx: DynamicContext): BoardToolsAuthorizeRequest {
  return {
    auth: ctx.session.auth.current ?? null,
    channel: { kind: ctx.channel.kind, metadata: ctx.channel.metadata ?? {} },
  };
}

async function fromAllowlist<T>(
  authorize: BoardToolsAuthorize,
  ctx: DynamicContext,
  slot: BoardToolName | "instructions",
  select: (allowed: AllowedTools) => T,
): Promise<T> {
  const check = async (): Promise<AllowedTools> => {
    try {
      const result = await authorize(requestOf(ctx));
      if (!result || typeof result !== "object" || Array.isArray(result)) return {};
      const allowed: AllowedTools = {};
      for (const name of BOARD_TOOL_NAMES) {
        if (!Object.hasOwn(result, name)) continue;
        const decision = normalizeDecision(name, result[name]);
        if (decision.allowed) allowed[name] = decision;
      }
      return allowed;
    } catch (error) {
      log.error("board tools authorization callback failed", {
        error,
        errorId: crypto.randomUUID(),
      });
      return {};
    }
  };
  const turn = turnDecisionsOf(authorize, ctx);
  if (!turn || !ctx.turn) return select(await check());
  return await ctx.memo(["authorize-tools", slot, ctx.turn.id], async () => {
    turn.all ??= check();
    return select(await turn.all);
  });
}

export async function authorizeBoardTool(
  tool: BoardToolName,
  settings: Settings,
  ctx: DynamicContext,
): Promise<NormalizedDecision> {
  const { authorizeTool, authorizeTools } = settings();
  if (authorizeTools !== undefined) {
    return fromAllowlist(authorizeTools, ctx, tool, (allowed) =>
      Object.hasOwn(allowed, tool) ? allowed[tool]! : { allowed: false },
    );
  }
  if (authorizeTool === undefined) return { allowed: true };
  const decisions = turnDecisionsOf(authorizeTool, ctx)?.byTool;
  const check = async (): Promise<NormalizedDecision> => {
    try {
      return normalizeDecision(tool, await authorizeTool({ ...requestOf(ctx), tool }));
    } catch (error) {
      log.error("board tool authorization callback failed", {
        error,
        errorId: crypto.randomUUID(),
        tool,
      });
      return { allowed: false };
    }
  };
  const turnId = ctx.turn?.id;
  if (turnId == null) return await check();
  const shared = (): Promise<NormalizedDecision> => {
    if (!decisions) return check();
    let pending = decisions.get(tool);
    if (pending === undefined) {
      pending = check();
      decisions.set(tool, pending);
    }
    return pending;
  };
  return (await ctx.memo(["authorize-tool", tool, turnId], shared)) ?? { allowed: false };
}

export async function authorizedBoardTools(
  settings: Settings,
  ctx: DynamicContext,
): Promise<ReadonlySet<BoardToolName>> {
  const { authorizeTool, authorizeTools } = settings();
  if (authorizeTools !== undefined) {
    const names = await fromAllowlist(authorizeTools, ctx, "instructions", (allowed) =>
      BOARD_TOOL_NAMES.filter((name) => Object.hasOwn(allowed, name)),
    );
    return new Set(names);
  }
  if (authorizeTool === undefined) return new Set(BOARD_TOOL_NAMES);
  const results = await Promise.all(
    BOARD_TOOL_NAMES.map(
      async (tool) => [tool, await authorizeBoardTool(tool, settings, ctx)] as const,
    ),
  );
  return new Set(results.filter(([, decision]) => decision.allowed).map(([tool]) => tool));
}

export function gateBoardTool<T extends DynamicToolResult>(
  tool: BoardToolName,
  settings: Settings,
  build: (ctx: DynamicContext, scope?: BoardToolScope) => T | null,
) {
  return defineDynamic(async (ctx): Promise<DynamicToolResult> => {
    const decision = await authorizeBoardTool(tool, settings, ctx);
    return decision.allowed ? build(ctx, decision.scope) : null;
  });
}
