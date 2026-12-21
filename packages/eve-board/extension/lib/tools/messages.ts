import { basename } from "node:path";

import { defineTool } from "eve/tools";
import { z } from "zod";

import type { BoardToolScope } from "../authorize.ts";
import { listAccessibleBoards } from "../boards.ts";
import { BOARD_DOWNLOAD_LIMIT, BOARD_TEXT_LIMIT, type BoardAttachment } from "../client.ts";
import { readLimited } from "../inbound.ts";
import {
  assertScopedThread,
  attach,
  boardMetadata,
  boardOption,
  clientFor,
  messageId,
  postId,
  replyTarget,
  requireContent,
  SHARED,
  sessionBoard,
  text,
  threadOrCurrent,
  uploadFiles,
  type Settings,
} from "./shared.ts";
import { summarize, summarizeThread, written } from "./summarizers.ts";

export function defineBoardBoardsTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "List the boards this agent can access, with each board's key or ID (`board`), display name, whether it is the team's default board, and visibility.",
    inputSchema: z.object({}),
    async execute(_input, ctx) {
      const meta = boardMetadata(ctx);
      return await listAccessibleBoards(settings(), {
        board: sessionBoard(ctx),
        profile: meta.boardProfile,
        team: meta.boardTeam,
      });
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

export function defineBoardReadTool(settings: Settings, scope?: BoardToolScope) {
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
      const board = (await clientFor(settings, boardKey, ctx, scope)).client;
      if (scope !== undefined) {
        if (link !== undefined) {
          throw new Error(
            `Link reads are not allowed on this turn; only board thread #${scope.thread} may be read.`,
          );
        }
        if (
          query.channel !== undefined ||
          query.label !== undefined ||
          query.text !== undefined ||
          query.mentions !== undefined ||
          query.before !== undefined ||
          query.limit !== undefined
        ) {
          throw new Error(
            `Channel reads are not allowed on this turn; only board thread #${scope.thread} may be read.`,
          );
        }
        return summarizeThread(await board.thread(assertScopedThread(id, scope), { after }));
      }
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

export function defineBoardReplyTool(settings: Settings, scope?: BoardToolScope) {
  return defineTool({
    description: `Post in a board thread right away, before your turn ends: progress while you work, a reply with files, or a reply in another thread. Defaults to this session's thread. In a session a board message started, your wake-up message says whether your final message is posted there when your turn ends: if it is, don't repeat it here, and if it is not, this is how you reply. If a reply already says everything, such as files with a line about them, end your turn with \`no_reply\`. ${SHARED}`,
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
      if (scope?.attachments === false && attach !== undefined && attach.length > 0) {
        throw new Error("File attachments are not allowed on this turn.");
      }
      requireContent(text, attach);
      const { client: board, targetId } = await replyTarget(settings, boardKey, id, ctx, scope);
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

export function defineBoardNoteTool(settings: Settings, scope?: BoardToolScope) {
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
      const { client: board, targetId } = await replyTarget(settings, boardKey, id, ctx, scope);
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

export function defineBoardReactTool(settings: Settings, scope?: BoardToolScope) {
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
      const { client } = await clientFor(settings, boardKey, ctx, scope);
      const targetId = scope === undefined ? id : assertScopedThread(id, scope);
      await client.react(targetId, emoji, { remove });
      return { ok: true };
    },
  });
}

export function defineBoardLabelTool(settings: Settings, scope?: BoardToolScope) {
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
      const { client } = await clientFor(settings, boardKey, ctx, scope);
      const targetId = scope === undefined ? id : assertScopedThread(id, scope);
      await client.label(targetId, {
        if: conditions,
        set,
        unset,
      });
      return { ok: true };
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

const activeDefaultDownloads = new Set<string>();

export function defineBoardDownloadTool(settings: Settings, scope?: BoardToolScope) {
  return defineTool({
    deferred: true,
    description:
      "Download an attachment from a board thread (shown in `read`'s `attachments` list) into the sandbox so you can inspect it with file tools. Defaults to this session's thread and `files/<filename>` without overwriting an existing file.",
    inputSchema: z.object({
      board: boardOption,
      id: messageId.optional(),
      filename: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Attachment filename as shown in `read`. Required when the thread has multiple attachments.",
        ),
      path: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Destination path in the sandbox (absolute, or relative to the workspace root). Defaults to `files/<filename>` without overwriting an existing file.",
        ),
    }),
    async execute({ board: boardKey, filename, id, path }, ctx) {
      if (scope?.attachments === false) {
        throw new Error("File attachments are not allowed on this turn.");
      }
      const { board: resolved, client } = await clientFor(settings, boardKey, ctx, scope);
      const targetId =
        scope !== undefined ? assertScopedThread(id, scope) : threadOrCurrent(id, ctx, resolved);
      const view = await client.thread(targetId);
      const all: BoardAttachment[] = [view.message, ...view.replies].flatMap((message) => [
        ...message.attachments,
      ]);
      if (all.length === 0) {
        throw new Error(`No attachments found in board thread #${targetId}.`);
      }
      let picked: BoardAttachment | undefined;
      if (filename !== undefined) {
        picked = [...all].reverse().find((attachment) => attachment.name === filename);
        if (picked === undefined) {
          const names = [...new Set(all.map((attachment) => attachment.name))].join(", ");
          throw new Error(
            `No attachment named "${filename}" in board thread #${targetId}. Available: ${names}`,
          );
        }
      } else if (all.length === 1) {
        picked = all[0];
      } else {
        const names = [...new Set(all.map((attachment) => attachment.name))].join(", ");
        throw new Error(
          `Multiple attachments in board thread #${targetId}; pass \`filename\`. Available: ${names}`,
        );
      }
      const content = await readLimited(await client.download(picked!.id), BOARD_DOWNLOAD_LIMIT);
      const rawName = basename(picked!.name).replace(/[^\w.-]/gu, "_");
      const safeName =
        rawName === "" || rawName === "." || rawName === ".." ? "attachment" : rawName;
      const destination = path ?? `files/${safeName}`;
      const sandbox = await ctx.getSandbox();
      if (path === undefined) {
        const lockKey = `${ctx.session.id}\0${destination}`;
        if (activeDefaultDownloads.has(lockKey)) {
          throw new Error(
            `${destination} already exists in the sandbox. Pass \`path\` explicitly to overwrite it.`,
          );
        }
        activeDefaultDownloads.add(lockKey);
        try {
          const existing = await sandbox.readFile({ path: destination });
          if (existing !== null) {
            await existing.cancel().catch(() => {});
            throw new Error(
              `${destination} already exists in the sandbox. Pass \`path\` explicitly to overwrite it.`,
            );
          }
          await sandbox.writeBinaryFile({ content, path: destination });
        } finally {
          activeDefaultDownloads.delete(lockKey);
        }
      } else {
        await sandbox.writeBinaryFile({ content, path: destination });
      }
      return { bytes: content.byteLength, name: picked!.name, path: destination };
    },
  });
}
