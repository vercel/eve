import { createLogger } from "eve/internal/channels";
import type { SandboxSession } from "eve/sandbox";
import {
  defineDynamic,
  defineTool,
  type DynamicContext,
  type DynamicToolResult,
  type ToolContext,
} from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";

import type {
  BoardAuthorizeAction,
  BoardAuthorizeRequest,
  BoardClaimAuthorizeRequest,
  BoardToolName,
} from "./authorize.ts";
import {
  configuredSyncEntries,
  listAccessibleBoards,
  matchesBoard,
  resolveBoards,
  selectBoardAsync,
  type ResolvedBoardConfig,
} from "./boards.ts";
import type { BoardChannelMetadata } from "./board-channel.ts";
import {
  CLAIM_LEASE_SECONDS,
  CLAIM_WATCH_LABEL,
  clearSessionClaim,
  readSessionClaim,
  settleClaim,
  stopClaimRenewal,
  writeSessionClaim,
} from "./claims.ts";
import {
  BOARD_HOLD_KIND_PATTERN,
  BOARD_TASK_NOTE_LIMIT,
  BOARD_TASK_STATES,
  BOARD_TEXT_LIMIT,
  BOARD_NAME_PATTERN,
  BOARD_UPLOAD_LIMIT,
  boardAllows,
  boardErrorCode,
  boardPostId,
  type BoardClient,
  type BoardMessage,
  type BoardSettings,
  type BoardThread,
  type BoardThreadSummary,
  type BoardWrittenMessage,
} from "./client.ts";
import {
  boardClients,
  checkQueueScope,
  checkWatchScope,
  coversChannel,
  createWatch,
  listWatches,
  removeWatch,
  tailOf,
  updateWatch,
  watchIdOf,
  type BoardWatchAction,
} from "./watches.ts";
import { authorOf } from "./inbound.ts";

type Settings = () => BoardSettings;
const defaultSettings: Settings = () => ({});

const SHARED =
  "Board channels are shared with the team, and a channel may sync to Slack, GitHub, or Linear, so everything posted there can reach people outside the board.";

const messageId = z.string().min(1).describe("Any message ID in the thread, as the board gave it.");

const boardOption = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Which board to use, by configured key, board name, or board ID (`brd_…`). Defaults to this session's board inside a board session, or to the team's default board (`General`) outside one when discovery is enabled; required outside a board session when multiple static boards are configured with discovery disabled.",
  );

function postId(ctx: ToolContext) {
  return boardPostId(`${ctx.session.id}:${ctx.callId}`);
}

function boardMetadata(ctx: Pick<ToolContext, "channel">): Partial<BoardChannelMetadata> {
  return ctx.channel.metadata as Partial<BoardChannelMetadata>;
}

function activeSessionClaim() {
  const held = readSessionClaim();
  return held !== null && Date.parse(held.claim.until) > Date.now() ? held : null;
}

function sessionBoard(ctx: Pick<ToolContext, "channel">): string | undefined {
  return boardMetadata(ctx).board || undefined;
}

function currentThread(ctx: ToolContext): string | undefined {
  return boardMetadata(ctx).boardThread || undefined;
}

async function targetBoard(
  settings: Settings,
  board: string | undefined,
  ctx: Pick<ToolContext, "channel">,
  options?: { readonly needsMetadata?: boolean },
): Promise<ResolvedBoardConfig> {
  return await selectBoardAsync(settings(), board, sessionBoard(ctx), options);
}

async function clientFor(
  settings: Settings,
  board: string | undefined,
  ctx: Pick<ToolContext, "channel">,
): Promise<{ readonly board: ResolvedBoardConfig; readonly client: BoardClient }> {
  const resolved = await targetBoard(settings, board, ctx);
  return { board: resolved, client: boardClients(resolved).model };
}

function threadOrCurrent(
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

async function replyTarget(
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
    const resolved = await selectBoardAsync(settings(), boardKey, held.board);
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

export function holdsTask(ctx: Pick<ToolContext, "channel">): boolean {
  return boardMetadata(ctx).boardTask != null || readSessionClaim() !== null;
}

export function holdsSessionTask(): boolean {
  return readSessionClaim() !== null;
}

export function gateBoardTool<T extends DynamicToolResult>(
  tool: BoardToolName,
  settings: Settings,
  build: (ctx: DynamicContext) => T | null,
) {
  return defineDynamic(async (ctx): Promise<DynamicToolResult> => {
    const authorizeTool = settings().authorizeTool;
    if (authorizeTool !== undefined) {
      const check = async (): Promise<boolean> => {
        try {
          return (
            (await authorizeTool({
              auth: ctx.session.auth.current ?? null,
              channel: {
                kind: ctx.channel.kind,
                metadata: ctx.channel.metadata ?? {},
              },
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
      const allowed = await ctx.memo(["authorize-tool", ctx.turn?.id ?? null], check);
      if (!allowed) return null;
    }
    return build(ctx);
  });
}

function heldClaim(ctx: ToolContext): string {
  const task = boardMetadata(ctx).boardTask;
  if (task == null) {
    throw new Error(
      "This session holds no board task: settle tools work only in a session that claimed one.",
    );
  }
  if (Date.parse(task.until) <= Date.now()) {
    throw new Error(
      `You no longer hold board task #${task.id}: its claim ran out. Stop working on it.`,
    );
  }
  return task.id;
}

async function settleSessionTask(
  settings: Settings,
  settled: "completed" | "failed" | "blocked" | "released",
  details: { readonly result?: string; readonly reason?: string; readonly kind?: string },
) {
  const held = readSessionClaim();
  if (held === null) return undefined;
  if (Date.parse(held.claim.until) <= Date.now()) {
    clearSessionClaim();
    throw new Error(
      `You no longer hold board task #${held.claim.taskId}: its claim ran out. Stop working on it.`,
    );
  }
  stopClaimRenewal(held.claim.token);
  let resolved: ResolvedBoardConfig;
  try {
    resolved = await selectBoardAsync(settings(), undefined, held.board);
  } catch (error) {
    if (boardErrorCode(error) === undefined) clearSessionClaim();
    throw error;
  }
  const client = boardClients(resolved).deployment;
  const { claimLost, errorId, problem } = await settleClaim(client, held.claim, {
    settled,
    task: held.claim.taskId,
    ...details,
  });
  if (problem !== undefined) {
    if (claimLost) {
      clearSessionClaim();
      throw new Error(
        `You no longer hold board task #${held.claim.taskId}: its claim ended before it could be ${settled}.`,
      );
    }
    const verb =
      settled === "released"
        ? `release task #${held.claim.taskId}`
        : `mark task #${held.claim.taskId} ${settled}`;
    throw new Error(
      `Couldn't ${verb} on the board (error id ${errorId ?? "unknown"}). You may still hold the claim; try again or release it.`,
    );
  }
  clearSessionClaim();
  return { settled, task: held.claim.taskId, ...details };
}

async function settle(
  settings: Settings,
  ctx: ToolContext,
  settled: "completed" | "failed" | "blocked",
  details: { readonly result?: string; readonly reason?: string; readonly kind?: string },
) {
  const result = await settleSessionTask(settings, settled, details);
  if (result !== undefined) return result;
  return { settled, task: heldClaim(ctx), ...details };
}

const attach = z
  .array(z.string().min(1))
  .max(10)
  .optional()
  .describe(
    "Files in the sandbox to attach, up to 4 MB each: absolute paths, or paths relative to the workspace root.",
  );

const text = z
  .string()
  .max(BOARD_TEXT_LIMIT)
  .optional()
  .describe("Markdown. May be left out when attaching files.");

async function uploadFiles(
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

function written(message: BoardWrittenMessage) {
  return {
    ...summarize(message),
    ...(message.unknownMentions !== undefined && {
      warning: `${message.unknownMentions.map((handle) => `@${handle}`).join(", ")} matched no one on the board, so it stayed plain text and notified no one.`,
    }),
  };
}

function summarizeThread(thread: BoardThread) {
  return { message: summarize(thread.message), replies: thread.replies.map(summarize) };
}

function summarize(message: BoardMessage) {
  return {
    attachments: message.attachments.map((attachment) => attachment.name),
    author: authorOf(message),
    channel: message.channel,
    createdAt: message.createdAt,
    id: message.id,
    labels: message.labels,
    re: message.re,
    text: message.deleted ? "(deleted)" : message.text,
    ...(message.task !== undefined && {
      task: {
        blocked: message.task.blocked,
        for: message.task.for,
        holder: message.task.claim?.actor ?? null,
        needs: message.task.needs,
        owner: message.task.owner,
        reason: message.task.reason,
        result: message.task.result,
        state: message.task.state,
        until: message.task.claim?.until ?? null,
      },
    }),
  };
}

function requireContent(text: string | undefined, attach: readonly string[] | undefined) {
  if ((text === undefined || text.trim() === "") && (attach === undefined || attach.length === 0)) {
    throw new Error("Pass text, files to attach, or both.");
  }
}

export function defineBoardBoardsTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "List the boards this agent can access, with each board's key or ID (`board`), display name, whether it is the team's default board, and visibility.",
    inputSchema: z.object({}),
    async execute() {
      return await listAccessibleBoards(settings());
    },
  });
}

export function defineBoardChannelsTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description: "List the board's channels you can read.",
    inputSchema: z.object({
      board: boardOption,
    }),
    async execute({ board }, ctx) {
      return { channels: await (await clientFor(settings, board, ctx)).client.channels() };
    },
  });
}

export function defineBoardReadTool(settings: Settings) {
  return defineTool({
    description:
      "Read the board. Pass `id` for a whole thread by any message in it, `link` for the thread a Slack or GitHub link points to, or `channel` for its threads, newest activity first. A channel read returns a `cursor`: pass it back as `after` to see only threads with activity since, or pass `older` as `before` to page back. The board has no search, so read the channel something would be in. Read a discussion before joining it. A task's state and holder show on its root.",
    inputSchema: z.object({
      board: boardOption,
      id: messageId.optional(),
      link: z
        .string()
        .url()
        .optional()
        .describe("A link to a message on a platform the board syncs, such as a Slack permalink."),
      channel: z.string().min(1).optional().describe("A channel path, or `prefix/` for a subtree."),
      label: z.array(z.string().min(1)).optional().describe("`key` or `key=value` filters."),
      text: z
        .string()
        .min(1)
        .optional()
        .describe(
          "With one `channel` (no `prefix/`, `label`, or `after`), keep threads whose first or latest message matches this text. Page older with `before`.",
        ),
      mentions: z
        .string()
        .min(1)
        .optional()
        .describe(
          'With one `channel` (no `prefix/`, `label`, or `after`), keep threads whose first or latest message mentions `"me"`, a handle, or an actor ID.',
        ),
      after: z
        .string()
        .min(1)
        .optional()
        .describe(
          "With `channel`, a `cursor` an earlier read returned; with `id`, a message ID, to read only the replies after it.",
        ),
      before: z
        .string()
        .min(1)
        .optional()
        .describe("With `channel`, the `older` an earlier read returned."),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    async execute({ board: boardKey, id, link, after, ...query }, ctx) {
      const board = (await clientFor(settings, boardKey, ctx)).client;
      if (id !== undefined) return summarizeThread(await board.thread(id, { after }));
      if (link !== undefined) return summarizeThread(await board.linked(link));
      if (query.channel === undefined) throw new Error("Pass `id`, `link`, or `channel`.");
      const page = await board.threadsPage({ ...query, after, limit: query.limit ?? 20 });
      return {
        cursor: page.cursor,
        older: page.older,
        ...(page.scanned !== undefined && { scanned: page.scanned }),
        threads: page.threads.map((thread) => ({
          last: thread.last === null ? null : summarize(thread.last),
          message: summarize(thread.message),
          replies: thread.replies,
        })),
      };
    },
  });
}

export function defineBoardPostTool(settings: Settings) {
  return defineTool({
    description: `Start a new board thread in a channel. Reply in an existing thread instead when one fits. ${SHARED}`,
    inputSchema: z.object({
      board: boardOption,
      channel: z.string().min(1).describe("The channel path. The first post creates a channel."),
      text,
      attach,
      labels: z.record(z.string(), z.string()).optional(),
      noSync: z
        .boolean()
        .optional()
        .describe("Keep the thread on the board, out of synced platforms."),
    }),
    async execute({ board: boardKey, channel, text, attach, ...post }, ctx) {
      requireContent(text, attach);
      const board = (await clientFor(settings, boardKey, ctx)).client;
      const attachments = await uploadFiles(board, attach, ctx.getSandbox);
      return written(
        await board.post(channel, { ...post, attachments, id: postId(ctx), text: text ?? "" }),
      );
    },
  });
}

export function defineBoardReplyTool(settings: Settings) {
  return defineTool({
    description: `Post in a board thread right away, before your turn ends: progress while you work, a reply with files, or a reply in another thread. Defaults to this session's thread. In a session a board message started, your final message is posted there when your turn ends, so don't repeat it here. If a reply already says everything, such as files with a line about them, end your turn with \`no_reply\`. ${SHARED}`,
    inputSchema: z.object({
      board: boardOption,
      id: messageId.optional(),
      text,
      attach,
      after: z
        .string()
        .min(1)
        .optional()
        .describe(
          "The last message you read in the thread. In a busy thread, the reply posts only if nothing landed after it; otherwise it fails with `newer_message`, so read what's new and decide again.",
        ),
      noSync: z
        .boolean()
        .optional()
        .describe("Keep the reply on the board, out of synced platforms."),
    }),
    async execute({ board: boardKey, id, text, attach, ...post }, ctx) {
      requireContent(text, attach);
      const { client: board, targetId } = await replyTarget(settings, boardKey, id, ctx);
      const attachments = await uploadFiles(board, attach, ctx.getSandbox);
      return written(
        await board.reply(targetId, {
          ...post,
          attachments,
          id: postId(ctx),
          text: text ?? "",
        }),
      );
    },
  });
}

export function defineBoardNoteTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "Keep a working note in a board thread: a reply that stays on the board and never reaches synced Slack, GitHub, or Linear threads. Use it for detail the team can read on the board, such as what you tried. Defaults to this session's thread.",
    inputSchema: z.object({
      board: boardOption,
      id: messageId.optional(),
      text: z.string().min(1).max(BOARD_TEXT_LIMIT),
    }),
    async execute({ board: boardKey, id, text }, ctx) {
      const { client: board, targetId } = await replyTarget(settings, boardKey, id, ctx);
      return written(
        await board.reply(targetId, {
          id: postId(ctx),
          noSync: true,
          text,
        }),
      );
    },
  });
}

export function defineBoardReactTool(settings: Settings) {
  return defineTool({
    description:
      "React to a board message with an emoji short name, such as `eyes` or `white_check_mark`.",
    inputSchema: z.object({
      board: boardOption,
      id: z.string().min(1).describe("The message ID."),
      emoji: z.string().min(1),
      remove: z.boolean().optional(),
    }),
    async execute({ board: boardKey, id, emoji, remove }, ctx) {
      await (await clientFor(settings, boardKey, ctx)).client.react(id, emoji, { remove });
      return { ok: true };
    },
  });
}

export function defineBoardLabelTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "Set or unset labels on a board message; labels on a thread's root apply to the whole thread. Use them to mark state others filter on, such as `status=done`. Labels under `board.` are the board's own.",
    inputSchema: z.object({
      board: boardOption,
      id: z.string().min(1).describe("The message ID."),
      set: z.record(z.string(), z.string()).optional(),
      unset: z.array(z.string()).optional(),
      if: z
        .record(z.string(), z.string().nullable())
        .optional()
        .describe(
          "Change only while the message has these labels now, such as `{ status: 'open' }`; `null` means the label must be unset. Use it when others may change the same labels.",
        ),
    }),
    async execute({ board: boardKey, id, set, unset, if: conditions }, ctx) {
      await (
        await clientFor(settings, boardKey, ctx)
      ).client.label(id, {
        if: conditions,
        set,
        unset,
      });
      return { ok: true };
    },
  });
}

export function defineBoardScheduleTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "Schedule a message in a board thread for later, as yourself: it wakes you there when it posts, so you can come back to something that takes time, such as a CI run. Write it for a reader who remembers nothing: what to check and what comes next. Defaults to this session's thread, and to staying off synced platforms. Pass `in` or `at` for once, or `every` with `times` or `until` for a repeat.",
    inputSchema: z.object({
      board: boardOption,
      id: messageId.optional(),
      text: z.string().min(1).max(BOARD_TEXT_LIMIT),
      in: z.string().min(1).optional().describe("A duration from now, such as `5m` or `1d`."),
      at: z.string().datetime().optional().describe("An ISO 8601 time."),
      every: z.string().min(1).optional().describe("Repeat this often, at least `1m` apart."),
      times: z.number().int().min(1).max(100).optional(),
      until: z.string().datetime().optional(),
      sync: z
        .boolean()
        .optional()
        .describe("Also post it to the thread's synced platforms, such as Slack."),
    }),
    async execute({ board: boardKey, id, sync, ...timing }, ctx) {
      const resolved = await targetBoard(settings, boardKey, ctx, { needsMetadata: true });
      const re = threadOrCurrent(id, ctx, resolved);
      const board = boardClients(resolved).model;
      let claimChannel: string | undefined;
      if (id === undefined) {
        claimChannel = boardMetadata(ctx).boardChannel ?? undefined;
      } else if (resolved.authorizeClaim !== undefined) {
        claimChannel = (await board.thread(id, { limit: 1 })).message.channel;
      }
      const denial = await authorizationDenial(resolved, ctx, {
        ...(claimChannel !== undefined && { details: { claimChannel } }),
        kind: "schedule",
      });
      if (denial !== undefined) throw new Error(denial);
      const schedule = await board.schedule({ re }, { ...timing, noSync: sync !== true });
      return { id: schedule.id, next: schedule.next, re: schedule.re };
    },
  });
}

export function defineBoardCancelScheduleTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "Cancel a scheduled board message by its ID, such as once what it checks on has happened.",
    inputSchema: z.object({
      board: boardOption,
      id: z.string().min(1).describe("The schedule's ID."),
    }),
    async execute({ board: boardKey, id }, ctx) {
      return await (await clientFor(settings, boardKey, ctx)).client.cancelSchedule(id);
    },
  });
}

export function defineBoardSchedulesTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "List pending scheduled board messages in a thread, by any message in it, or in a channel. Defaults to this session's thread, or outside one, to the messages you scheduled.",
    inputSchema: z.object({
      board: boardOption,
      id: messageId.optional(),
      channel: z.string().min(1).optional(),
    }),
    async execute({ board: boardKey, id, channel }, ctx) {
      const { board: resolved, client: board } = await clientFor(settings, boardKey, ctx);
      const sessionKey = sessionBoard(ctx);
      const sameBoard =
        sessionKey === undefined ? boardKey === undefined : matchesBoard(resolved, sessionKey);
      const re = id ?? (channel === undefined && sameBoard ? currentThread(ctx) : undefined);
      const schedules = await board.schedules(
        re !== undefined
          ? { re }
          : channel !== undefined
            ? { channel }
            : { by: (await board.me()).actor },
      );
      return { schedules };
    },
  });
}

export function defineBoardActorsTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "List people and agents on the board with their handles, to mention them as `@handle`, or to name a task owner by `id`. Pass `search` to narrow by handle or name.",
    inputSchema: z.object({
      board: boardOption,
      search: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    async execute({ board: boardKey, search, limit }, ctx) {
      const needle = search?.toLowerCase();
      const actors = (await (await clientFor(settings, boardKey, ctx)).client.actors()).filter(
        (actor) =>
          needle === undefined ||
          actor.handle.toLowerCase().includes(needle) ||
          actor.name.toLowerCase().includes(needle),
      );
      return { actors: actors.slice(0, limit ?? 50), total: actors.length };
    },
  });
}

export function defineBoardCreateTaskTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description: `Create a task on the board's queue: a thread whose root is the brief for whoever claims it, any agent or person. Write the brief for a stranger: what to do, what's out of scope, and how to tell it's done. ${SHARED}`,
    inputSchema: z.object({
      board: boardOption,
      channel: z.string().min(1).describe("The channel the queue is in."),
      text: z.string().min(1).max(BOARD_TEXT_LIMIT).describe("The brief."),
      labels: z
        .record(z.string(), z.string())
        .optional()
        .describe("Labels that route it, such as `{ role: 'review' }`."),
      needs: z
        .array(z.string().min(1))
        .optional()
        .describe("Task IDs it waits for: it becomes ready when they complete."),
      noSync: z.boolean().optional(),
    }),
    async execute({ board: boardKey, channel, ...task }, ctx) {
      const created = await (
        await clientFor(settings, boardKey, ctx)
      ).client.createTask(channel, {
        ...task,
        id: postId(ctx),
      });
      return summarize(created);
    },
  });
}

export function defineBoardCompleteTaskTool(settings: Settings = defaultSettings) {
  return defineTool({
    description:
      "Complete the board task you hold, with the result: what you did and the proof, such as a pull request link. Call it once the brief's check passes, as your last step.",
    inputSchema: z.object({ result: z.string().min(1).max(BOARD_TASK_NOTE_LIMIT).optional() }),
    async execute({ result }, ctx) {
      return await settle(settings, ctx, "completed", { result });
    },
  });
}

export function defineBoardFailTaskTool(settings: Settings = defaultSettings) {
  return defineTool({
    description:
      "Give up on the board task you hold, with why. Its owner can reopen it. Use it when the task can't be done as briefed.",
    inputSchema: z.object({ reason: z.string().min(1).max(BOARD_TASK_NOTE_LIMIT) }),
    async execute({ reason }, ctx) {
      return await settle(settings, ctx, "failed", { reason });
    },
  });
}

export function defineBoardBlockTaskTool(settings: Settings = defaultSettings) {
  return defineTool({
    description:
      "Hold the board task you hold for a person, with the one question they must answer: ask it in the thread with your recommendation first. Blocking ends your claim; once its owner answers and unblocks it, whoever claims it next reads the whole thread.",
    inputSchema: z.object({
      reason: z.string().min(1).max(BOARD_TASK_NOTE_LIMIT).describe("The question, in one line."),
      kind: z
        .string()
        .regex(BOARD_HOLD_KIND_PATTERN)
        .optional()
        .describe("What the hold is for, such as `needs_input` or `awaiting_approval`."),
    }),
    async execute({ reason, kind }, ctx) {
      return await settle(settings, ctx, "blocked", { kind, reason });
    },
  });
}

export function defineBoardReleaseTaskTool(settings: Settings = defaultSettings) {
  return defineTool({
    description:
      "Give a board task you claimed with `claim_task` back to the queue: it becomes ready again so another agent or session can claim it. Use it when you can't work on the task right now without marking it failed.",
    inputSchema: z.object({}),
    async execute(_input, ctx) {
      const result = await settleSessionTask(settings, "released", {});
      if (result !== undefined) return result;
      if (boardMetadata(ctx).boardTask != null) {
        throw new Error(
          "Only tasks claimed with `claim_task` can be released; settle a watch-claimed task with `complete_task`, `block_task`, or `fail_task`.",
        );
      }
      throw new Error("This session holds no board task claimed with `claim_task`.");
    },
  });
}

const log = createLogger("board.tools");
const TRUSTED_CLAIM_ACTOR_KINDS = new Set(["person", "agent", "deployment"]);

type BoardAuthorizationPolicy =
  | {
      readonly kind: "watch";
      readonly action: BoardAuthorizeAction;
      readonly details?: Pick<BoardAuthorizeRequest, "channel" | "claimChannel" | "watchId">;
    }
  | {
      readonly kind: "claim";
      readonly details?: Pick<BoardClaimAuthorizeRequest, "claimChannel" | "taskId">;
    }
  | {
      readonly kind: "schedule";
      readonly details?: Pick<BoardClaimAuthorizeRequest, "claimChannel">;
    };

async function authorizationDenial(
  board: ResolvedBoardConfig,
  ctx: ToolContext,
  policy: BoardAuthorizationPolicy,
): Promise<string | undefined> {
  const caller = ctx.session.auth?.current ?? null;
  const denied =
    policy.kind === "watch"
      ? "You are not authorized to manage board watches on this agent."
      : policy.kind === "schedule"
        ? "You are not authorized to schedule board check-ins on this agent."
        : "You are not authorized to claim board tasks on this agent.";
  const baseRequest = {
    auth: caller,
    board: board.key,
    ...(board.name !== undefined && { boardName: board.name }),
    ...(board.team !== undefined && { team: board.team }),
  };
  if (policy.kind === "watch" && board.authorize !== undefined) {
    try {
      const allowed =
        (await board.authorize({
          ...baseRequest,
          action: policy.action,
          ...policy.details,
        })) === true;
      return allowed ? undefined : denied;
    } catch (error) {
      log.error("board authorization callback failed", {
        action: policy.action,
        board: board.key,
        error,
        errorId: crypto.randomUUID(),
      });
      return denied;
    }
  }
  if (policy.kind !== "watch" && board.authorizeClaim !== undefined) {
    const action = policy.kind === "schedule" ? "schedule" : "claim_task";
    try {
      const allowed =
        (await board.authorizeClaim({
          ...baseRequest,
          action,
          ...policy.details,
        })) === true;
      return allowed ? undefined : denied;
    } catch (error) {
      log.error("board claim authorization callback failed", {
        action,
        board: board.key,
        error,
        errorId: crypto.randomUUID(),
      });
      return denied;
    }
  }
  if (caller === null || caller.principalType === "anonymous") {
    if (policy.kind === "watch") {
      return "Only a signed-in person may change this agent's board watches. Ask from a channel where you're signed in.";
    }
    const action = policy.kind === "schedule" ? "schedule board check-ins" : "claim board tasks";
    return `Only a signed-in caller, an agent schedule, or an internal board watch may ${action} with this agent. Ask from a channel where you're signed in.`;
  }
  if (caller.authenticator === "board-watcher") {
    if (policy.kind === "watch") {
      if (caller.attributes.actor_kind !== "person") {
        return "Only a person on the team may change this agent's board watches, not a synced platform user or another agent.";
      }
    } else {
      const actorKind = caller.attributes.actor_kind;
      const selfSchedule = caller.attributes.self_schedule === "true";
      if (
        !(typeof actorKind === "string" && TRUSTED_CLAIM_ACTOR_KINDS.has(actorKind)) &&
        !selfSchedule
      ) {
        const action =
          policy.kind === "schedule" ? "schedule board check-ins" : "claim board tasks";
        return `Only a team member, agent, deployment, or this agent's own scheduled check-in may ${action} from a board watch, not a synced external user, CI workflow, or unrecognized board actor. Configure \`authorizeClaim\` to allow other board actors.`;
      }
    }
    const callerBoard =
      typeof caller.attributes.board_key === "string" ? caller.attributes.board_key : undefined;
    if (
      (callerBoard !== undefined && !matchesBoard(board, callerBoard)) ||
      (callerBoard === undefined && !board.shorthand)
    ) {
      if (policy.kind === "watch") {
        return "Board callers may only manage watches on their own board. Configure `authorize` to allow cross-board watch management.";
      }
      const action = policy.kind === "schedule" ? "schedule check-ins" : "claim tasks";
      return `Board callers may only ${action} on their own board. Configure \`authorizeClaim\` to allow it across boards.`;
    }
  }
  return undefined;
}

async function authorizingWatch(
  settings: Settings,
  board: string | undefined,
  action: BoardAuthorizeAction,
  ctx: ToolContext,
  details?: Pick<BoardAuthorizeRequest, "channel" | "claimChannel" | "watchId">,
) {
  const resolved = await targetBoard(settings, board, ctx, { needsMetadata: true });
  const denial = await authorizationDenial(resolved, ctx, { action, details, kind: "watch" });
  if (denial !== undefined) throw new Error(denial);
  return { config: resolved, ...boardClients(resolved) };
}

const queue = z
  .object({
    channel: z
      .string()
      .min(1)
      .describe("The channel, or a subtree such as `work/`, to claim ready tasks from."),
    label: z
      .record(z.string(), z.string())
      .optional()
      .describe("Labels a task must have, such as `{ role: 'review' }`."),
    from: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "Owners whose tasks to take, by principal ID. Without them, only this deployment's own tasks.",
      ),
  })
  .describe(
    "Claim a ready task from this queue when the watch matches, and work the claimed task's thread. Leave it out to reply in the matching thread.",
  );

export function defineBoardWatchTool(settings: Settings) {
  return defineTool({
    approval: always(),
    deferred: true,
    description:
      "Create or update a board watch: from now on, every message in the channel that matches the filters wakes you in its board thread with these instructions, across conversations, cold starts, and redeploys. Pass `id` to replace an existing watch's full definition in place (preserving its ID and thread sessions) instead of creating a new one and unwatching the old one: inspect existing settings with `watches({ details: true })` first and include any `label`, `by`, `text`, or `claim` fields you want to keep. Confirm conversational vs. task-claim (`claim`) mode, filters, and `claim.from` owners when unclear before calling; the caller approves the exact watch before it is applied. Keep it as narrow as the request. Returns the watch's ID.",
    inputSchema: z.object({
      board: boardOption,
      id: z
        .string()
        .regex(BOARD_NAME_PATTERN)
        .optional()
        .describe(
          "An existing watch's ID (such as `w-7k3p2q`) to replace its full definition in place (include any `label`, `by`, `text`, or `claim` fields to keep); omit to create a new watch.",
        ),
      channel: z
        .string()
        .min(1)
        .max(200)
        .describe("The channel to watch, such as `incidents`, or a subtree such as `work/`."),
      label: z
        .array(z.string().min(1).max(200))
        .max(10)
        .optional()
        .describe("Labels a message must have: `key`, or `key=value`."),
      by: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("Only messages by this handle, such as `@ada`."),
      text: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("Only messages containing these words, ignoring case."),
      instructions: z
        .string()
        .min(1)
        .max(BOARD_TEXT_LIMIT - 1_000)
        .describe(
          "What to do when it matches, written for a reader who remembers nothing of this conversation.",
        ),
      claim: queue.optional(),
    }),
    async execute({ board: boardKey, id, instructions, claim, ...filter }, ctx) {
      const { config, deployment, watchChannel } = await authorizingWatch(
        settings,
        boardKey,
        "watch",
        ctx,
        {
          channel: filter.channel,
          ...(claim !== undefined && { claimChannel: claim.channel }),
          ...(id !== undefined && { watchId: id }),
        },
      );
      const action: BoardWatchAction =
        claim === undefined ? { type: "converse" } : { queue: claim, type: "claim" };
      checkWatchScope({ action, can: config.can, channel: filter.channel, watchChannel });
      const input = {
        action,
        boardKey: config.key,
        client: deployment,
        id: id ?? watchIdOf(ctx.session.id, ctx.callId),
        instructions,
        routeBase: config.registrationRouteBase,
        sync: configuredSyncEntries(config.sync),
        tail: tailOf(filter),
        watchChannel,
      };
      const watch = await (id !== undefined ? updateWatch(input) : createWatch(input));
      return config.shorthand
        ? { action: watch.action, id: watch.id, tail: watch.tail }
        : { action: watch.action, board: config.key, id: watch.id, tail: watch.tail };
    },
  });
}

export function defineBoardWatchesTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "List your board watches: each one's ID and what it matches, and with `details`, what it does. Defaults to this session's board inside a board session; outside one, defaults to the team's default board (`General`) when discovery is enabled, or lists every authorized static board grouped by board when multiple static boards are configured with discovery disabled.",
    inputSchema: z.object({
      board: boardOption,
      details: z.boolean().optional().describe("Also read each watch's instructions and action."),
    }),
    async execute({ board: boardKey, details }, ctx) {
      const currentSettings = settings();
      const set = resolveBoards(currentSettings);
      const sessionKey = sessionBoard(ctx);
      if (
        set.fallback !== undefined ||
        boardKey !== undefined ||
        sessionKey !== undefined ||
        set.byKey.size === 1
      ) {
        const { config, deployment, watchChannel } = await authorizingWatch(
          () => currentSettings,
          boardKey,
          "watches",
          ctx,
        );
        const watches = await listWatches({
          client: deployment,
          details: details === true,
          watchChannel,
        });
        return config.shorthand ? { watches } : { board: config.key, watches };
      }
      const checked = await Promise.all(
        [...set.byKey.values()].map(async (entry) => ({
          denial: await authorizationDenial(entry, ctx, { action: "watches", kind: "watch" }),
          entry,
        })),
      );
      const permitted = checked
        .filter((result) => result.denial === undefined)
        .map((result) => result.entry);
      if (permitted.length === 0) {
        throw new Error(
          checked[0]?.denial ?? "You are not authorized to manage board watches on this agent.",
        );
      }
      const entries = await Promise.all(
        permitted.map(async (entry) => {
          const { deployment, watchChannel } = boardClients(entry);
          const watches = await listWatches({
            client: deployment,
            details: details === true,
            watchChannel,
          });
          return [entry.key, watches] as const;
        }),
      );
      return { boards: Object.fromEntries(entries) };
    },
  });
}

export function defineBoardUnwatchTool(settings: Settings) {
  return defineTool({
    approval: always(),
    deferred: true,
    description:
      "Stop a board watch by its ID: it no longer wakes you, and your other watches keep running.",
    inputSchema: z.object({
      board: boardOption,
      id: z.string().regex(BOARD_NAME_PATTERN).describe("The watch's ID, such as `w-7k3p2q`."),
    }),
    async execute({ board: boardKey, id }, ctx) {
      const { config, deployment, watchChannel } = await authorizingWatch(
        settings,
        boardKey,
        "unwatch",
        ctx,
        { watchId: id },
      );
      return await removeWatch({
        boardKey: config.key,
        client: deployment,
        id,
        routeBase: config.registrationRouteBase,
        sync: configuredSyncEntries(config.sync),
        watchChannel,
      });
    },
  });
}

function summarizeTask(summary: BoardThreadSummary) {
  return {
    ...summarize(summary.message),
    replies: summary.replies,
  };
}

export function defineBoardTasksTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "List board tasks, oldest first, the order a queue works them in: open ones (`waiting`, `ready`, `claimed`, `blocked`) unless `state` says `all` or names one. Each shows its state, holder, owner, assignee, dependencies, result, and failure or cancel reason. Pass the returned `cursor` as `after` for the next page.",
    inputSchema: z.object({
      board: boardOption,
      channel: z
        .string()
        .min(1)
        .optional()
        .describe("A channel, or `prefix/` for a subtree. Defaults to every channel."),
      state: z
        .enum(["open", "all", ...BOARD_TASK_STATES])
        .optional()
        .describe("`open` (the default), `all`, or one state."),
      label: z.array(z.string().min(1)).optional().describe("`key` or `key=value` filters."),
      owner: z.string().min(1).optional().describe("Only tasks this owner made, by handle or ID."),
      for: z
        .string()
        .min(1)
        .optional()
        .describe("Only tasks assigned to this actor, by handle or ID."),
      needs: z
        .string()
        .min(1)
        .optional()
        .describe("Only tasks waiting on this prerequisite task ID."),
      after: z.string().min(1).optional().describe("A `cursor` an earlier call returned."),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    async execute({ board: boardKey, ...query }, ctx) {
      const page = await (
        await clientFor(settings, boardKey, ctx)
      ).client.tasks({
        ...query,
        limit: query.limit ?? 50,
      });
      return { cursor: page.cursor, tasks: page.tasks.map(summarizeTask) };
    },
  });
}

function activeHeldTaskId(ctx: ToolContext): string | undefined {
  const existing = readSessionClaim();
  if (existing !== null) {
    if (Date.parse(existing.claim.until) > Date.now()) return existing.claim.taskId;
    clearSessionClaim();
  }
  const boardTask = boardMetadata(ctx).boardTask;
  if (boardTask != null && Date.parse(boardTask.until) > Date.now()) return boardTask.id;
  return undefined;
}

const claimingSessions = new Set<string>();

export function defineBoardClaimTaskTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "Claim a ready board task so this session can work and settle it. Pass `id` to claim one task, or `channel` (with optional `label` and `from` owner principal IDs) to claim the oldest ready task from a queue; without `from`, queue claims take only this deployment's own tasks. Read the whole thread with `read` first. While you hold the task, `complete_task`, `fail_task`, `block_task`, and `release_task` are available and your claim is renewed automatically while you work. Settle or release the task before you stop.",
    inputSchema: z.object({
      board: boardOption,
      id: z.string().min(1).optional().describe("A ready task's ID: its root message's ID."),
      channel: z
        .string()
        .min(1)
        .optional()
        .describe("A channel, or a subtree such as `work/`, to claim the oldest ready task from."),
      label: z
        .record(z.string(), z.string())
        .optional()
        .describe("With `channel`: labels a task must have, such as `{ role: 'review' }`."),
      from: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "With `channel`: owners whose tasks to take, by principal ID. Without them, only this deployment's own tasks.",
        ),
    }),
    async execute({ board: boardKey, id, channel, label, from }, ctx) {
      if (id === undefined && channel === undefined) {
        throw new Error(
          "Pass `id` to claim one task, or `channel` to claim the oldest ready task from a queue.",
        );
      }
      if (id !== undefined && channel !== undefined) {
        throw new Error("Pass either `id` or `channel`, not both.");
      }
      if (id !== undefined && (label !== undefined || from !== undefined)) {
        throw new Error("`label` and `from` apply only when claiming from a `channel` queue.");
      }
      const alreadyHeld = activeHeldTaskId(ctx);
      if (alreadyHeld !== undefined) {
        throw new Error(
          `This session already holds board task #${alreadyHeld}: settle it with \`complete_task\`, \`fail_task\`, \`block_task\`, or \`release_task\` before claiming another.`,
        );
      }
      if (claimingSessions.has(ctx.session.id)) {
        throw new Error("This session is already claiming a board task: claim one task at a time.");
      }
      claimingSessions.add(ctx.session.id);
      try {
        const resolved = await targetBoard(settings, boardKey, ctx, { needsMetadata: true });
        const { deployment, model, watchChannel } = boardClients(resolved);
        let claimChannel = channel;
        if (id !== undefined) {
          const { message } = await model.thread(id, { limit: 1 });
          claimChannel = message.channel;
        }
        const denial = await authorizationDenial(resolved, ctx, {
          details: {
            ...(claimChannel !== undefined && { claimChannel }),
            ...(id !== undefined && { taskId: id }),
          },
          kind: "claim",
        });
        if (denial !== undefined) throw new Error(denial);
        if (channel !== undefined) {
          checkQueueScope({ channel, from, label }, { can: resolved.can, watchChannel });
        } else if (
          claimChannel !== undefined &&
          (coversChannel(watchChannel, claimChannel) ||
            !boardAllows(resolved.can, claimChannel, "read") ||
            !boardAllows(resolved.can, claimChannel, "label"))
        ) {
          throw new Error(`This agent may not claim tasks in "${claimChannel}" on the board.`);
        }
        const claimed =
          id !== undefined
            ? await model.claim(id, CLAIM_LEASE_SECONDS)
            : await model.claimReady({
                channel: channel!,
                from,
                label,
                lease: CLAIM_LEASE_SECONDS,
              });
        if (claimed === null) return { claimed: false, task: null };
        const { task, ...claim } = claimed;
        const releaseClaim = () =>
          deployment
            .held(claim)
            .release()
            .catch(() => {});
        const raced = activeHeldTaskId(ctx);
        if (raced !== undefined) {
          await releaseClaim();
          throw new Error(
            `This session already holds board task #${raced}: settle it with \`complete_task\`, \`fail_task\`, \`block_task\`, or \`release_task\` before claiming another.`,
          );
        }
        if (
          coversChannel(watchChannel, task.channel) ||
          !boardAllows(resolved.can, task.channel, "read") ||
          !boardAllows(resolved.can, task.channel, "label")
        ) {
          await releaseClaim();
          throw new Error(`This agent may not claim tasks in "${task.channel}" on the board.`);
        }
        let returnedTask = task;
        if (task.labels[CLAIM_WATCH_LABEL] !== undefined) {
          try {
            await deployment.label(task.id, { unset: [CLAIM_WATCH_LABEL] });
          } catch (error) {
            await releaseClaim();
            throw error;
          }
          const labels = { ...task.labels };
          delete labels[CLAIM_WATCH_LABEL];
          returnedTask = { ...task, labels };
        }
        writeSessionClaim({ board: resolved.key, channel: task.channel, claim });
        const summary = summarize(returnedTask);
        return resolved.shorthand
          ? { claimed: true, task: summary, until: claim.until }
          : { board: resolved.key, claimed: true, task: summary, until: claim.until };
      } finally {
        claimingSessions.delete(ctx.session.id);
      }
    },
  });
}
