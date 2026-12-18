import { createLogger } from "eve/internal/channels";
import { defineDynamic, type DynamicContext, type DynamicToolResult } from "eve/tools";

import type { BoardToolName } from "../authorize.ts";
import type { Settings } from "./shared.ts";

const log = createLogger("board.tools");

async function authorizeBoardTool(
  tool: BoardToolName,
  settings: Settings,
  ctx: DynamicContext,
): Promise<boolean> {
  const authorizeTool = settings().authorizeTool;
  if (authorizeTool === undefined) return true;
  const check = async (): Promise<boolean> => {
    try {
      return (
        (await authorizeTool({
          auth: ctx.session.auth.current ?? null,
          channel: { kind: ctx.channel.kind, metadata: ctx.channel.metadata ?? {} },
          tool,
        })) === true
      );
    } catch (error) {
      log.error("board tool authorization callback failed", {
        error,
        errorId: crypto.randomUUID(),
        tool,
      });
      return false;
    }
  };
  const turnId = ctx.turn?.id;
  if (turnId == null) return await check();
  return (await ctx.memo(["authorize-tool", tool, turnId], check)) === true;
}

export function gateBoardTool<T extends DynamicToolResult>(
  tool: BoardToolName,
  settings: Settings,
  build: (ctx: DynamicContext) => T | null,
) {
  return defineDynamic(async (ctx): Promise<DynamicToolResult> =>
    (await authorizeBoardTool(tool, settings, ctx)) ? build(ctx) : null,
  );
}
