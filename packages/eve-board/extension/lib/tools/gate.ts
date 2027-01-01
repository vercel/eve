import { createLogger } from "eve/internal/channels";
import { defineDynamic, type DynamicContext, type DynamicToolResult } from "eve/tools";

import {
  BOARD_THREAD_SCOPED_TOOL_NAMES,
  type BoardToolName,
  type BoardToolScope,
} from "../authorize.ts";
import type { Settings } from "./shared.ts";

const log = createLogger("board.tools");
const THREAD_SCOPED_TOOLS: ReadonlySet<string> = new Set(BOARD_THREAD_SCOPED_TOOL_NAMES);

type NormalizedDecision =
  | { readonly allowed: false }
  | { readonly allowed: true; readonly scope?: BoardToolScope };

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

async function authorizeBoardTool(
  tool: BoardToolName,
  settings: Settings,
  ctx: DynamicContext,
): Promise<NormalizedDecision> {
  const authorizeTool = settings().authorizeTool;
  if (authorizeTool === undefined) return { allowed: true };
  const check = async (): Promise<NormalizedDecision> => {
    try {
      return normalizeDecision(
        tool,
        await authorizeTool({
          auth: ctx.session.auth.current ?? null,
          channel: { kind: ctx.channel.kind, metadata: ctx.channel.metadata ?? {} },
          tool,
        }),
      );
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
  return (await ctx.memo(["authorize-tool", tool, turnId], check)) ?? { allowed: false };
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
