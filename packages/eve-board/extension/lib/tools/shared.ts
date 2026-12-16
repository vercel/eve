import type { SandboxSession } from "eve/sandbox";
import type { ToolContext } from "eve/tools";
import { z } from "zod";

import {
  matchesBoard,
  selectBoardAsync,
  selectSessionBoard,
  type ResolvedBoardConfig,
} from "../boards.ts";
import type { BoardChannelMetadata } from "../board-channel.ts";
import { readSessionClaim, type SessionBoardClaim } from "../claims.ts";
import {
  BOARD_TEXT_LIMIT,
  BOARD_UPLOAD_LIMIT,
  boardPostId,
  type BoardClient,
  type BoardSettings,
} from "../client.ts";
import type { BoardSessionRef } from "../tenancy.ts";
import { boardClients } from "../watches.ts";

export type Settings = () => BoardSettings;
export const defaultSettings: Settings = () => ({});

export const SHARED =
  "Board channels are shared with the team, and a channel may sync to Slack, GitHub, or Linear, so everything posted there can reach people outside the board.";

export const messageId = z
  .string()
  .min(1)
  .describe("Any message ID in the thread, as the board gave it.");

export const boardOption = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Which board to use, by configured key, board name, or board ID (`brd_…`). Defaults to this session's board inside a board session, or to the team's default board (`General`) outside one when discovery is enabled; required outside a board session when multiple static boards are configured with discovery disabled.",
  );

export const attach = z
  .array(z.string().min(1))
  .max(10)
  .optional()
  .describe(
    "Files in the sandbox to attach, up to 4 MB each: absolute paths, or paths relative to the workspace root.",
  );

export const text = z
  .string()
  .max(BOARD_TEXT_LIMIT)
  .optional()
  .describe("Markdown. May be left out when attaching files.");

export function postId(ctx: ToolContext) {
  return boardPostId(`${ctx.session.id}:${ctx.callId}`);
}

export function boardMetadata(ctx: Pick<ToolContext, "channel">): Partial<BoardChannelMetadata> {
  return ctx.channel.metadata as Partial<BoardChannelMetadata>;
}

export function activeSessionClaim() {
  const held = readSessionClaim();
  return held !== null && Date.parse(held.claim.until) > Date.now() ? held : null;
}

export function heldSessionRef(
  held: SessionBoardClaim,
  ctx: Pick<ToolContext, "channel">,
): BoardSessionRef {
  const meta = boardMetadata(ctx);
  return {
    board: held.board,
    origin: meta.boardOrigin,
    principal: meta.boardPrincipal,
    profile: held.profile,
    team: held.team,
    turn: meta.boardTurn,
  };
}

export function sessionBoard(ctx: Pick<ToolContext, "channel">): string | undefined {
  return boardMetadata(ctx).board || undefined;
}

export function currentThread(ctx: ToolContext): string | undefined {
  return boardMetadata(ctx).boardThread || undefined;
}

export async function targetBoard(
  settings: Settings,
  board: string | undefined,
  ctx: Pick<ToolContext, "channel">,
  options?: { readonly needsMetadata?: boolean },
): Promise<ResolvedBoardConfig> {
  const meta = boardMetadata(ctx);
  return await selectSessionBoard(
    settings(),
    board,
    {
      board: sessionBoard(ctx),
      origin: meta.boardOrigin,
      principal: meta.boardPrincipal,
      profile: meta.boardProfile,
      team: meta.boardTeam,
      turn: meta.boardTurn,
    },
    options,
  );
}

export async function clientFor(
  settings: Settings,
  board: string | undefined,
  ctx: Pick<ToolContext, "channel">,
): Promise<{ readonly board: ResolvedBoardConfig; readonly client: BoardClient }> {
  const resolved = await targetBoard(settings, board, ctx);
  return { board: resolved, client: boardClients(resolved).model };
}

export function threadOrCurrent(
  id: string | undefined,
  ctx: ToolContext,
  target: ResolvedBoardConfig,
): string {
  if (id !== undefined) return id;
  const sessionKey = sessionBoard(ctx);
  if (sessionKey !== undefined && !matchesBoard(target, sessionKey)) {
    throw new Error(
      `Pass the thread's \`id\`: this session's thread is on board "${sessionKey}", not "${target.key}".`,
    );
  }
  const thread = currentThread(ctx);
  if (thread === undefined) {
    throw new Error("Pass the thread's `id`: this session didn't start from a board thread.");
  }
  return thread;
}

export async function replyTarget(
  settings: Settings,
  boardKey: string | undefined,
  id: string | undefined,
  ctx: ToolContext,
): Promise<{
  readonly board: ResolvedBoardConfig;
  readonly client: BoardClient;
  readonly targetId: string;
}> {
  if (id !== undefined) {
    const { board, client } = await clientFor(settings, boardKey, ctx);
    return { board, client, targetId: id };
  }
  const meta = boardMetadata(ctx);
  if (meta.boardThread) {
    const { board, client } = await clientFor(settings, boardKey, ctx);
    const sessionKey = meta.board || undefined;
    if (sessionKey !== undefined) {
      if (!matchesBoard(board, sessionKey)) {
        throw new Error(
          `Pass the thread's \`id\`: this session's thread is on board "${sessionKey}", not "${board.key}".`,
        );
      }
    } else if (boardKey !== undefined && !board.shorthand) {
      const own = await selectBoardAsync(settings(), undefined, undefined).catch(() => undefined);
      if (own === undefined || !matchesBoard(board, own.key)) {
        throw new Error(
          `Pass the thread's \`id\`: this session's thread isn't on board "${board.key}".`,
        );
      }
    }
    return { board, client, targetId: meta.boardThread };
  }
  const held = activeSessionClaim();
  if (held !== null) {
    const resolved = await selectSessionBoard(settings(), boardKey, heldSessionRef(held, ctx));
    if (boardKey !== undefined && !matchesBoard(resolved, held.board)) {
      throw new Error(
        `Pass the thread's \`id\`: this session holds task #${held.claim.taskId} on board "${held.board}", not "${resolved.key}".`,
      );
    }
    return {
      board: resolved,
      client: boardClients(resolved).model,
      targetId: held.claim.taskId,
    };
  }
  throw new Error("Pass the thread's `id`: this session didn't start from a board thread.");
}

export async function uploadFiles(
  board: BoardClient,
  paths: readonly string[] | undefined,
  getSandbox: () => Promise<SandboxSession>,
): Promise<string[] | undefined> {
  if (paths === undefined || paths.length === 0) return undefined;
  const sandbox = await getSandbox();
  const files = [];
  for (const path of paths) {
    const data = await sandbox.readBinaryFile({ path });
    if (data === null) throw new Error(`There is no file at ${path} in the sandbox.`);
    if (data.byteLength > BOARD_UPLOAD_LIMIT) {
      throw new Error(`${path} is over 4 MB, the most a board attachment can be.`);
    }
    const name = path.split("/").pop() || "file";
    files.push({ data, name });
  }
  const ids = [];
  for (const file of files) ids.push((await board.upload(file)).id);
  return ids;
}

export function requireContent(text: string | undefined, attach: readonly string[] | undefined) {
  if ((text === undefined || text.trim() === "") && (attach === undefined || attach.length === 0)) {
    throw new Error("Pass text, files to attach, or both.");
  }
}
