import { defineTool } from "eve/tools";
import { z } from "zod";

import type { BoardToolScope } from "../authorize.ts";
import { matchesBoard } from "../boards.ts";
import { BOARD_CHANNEL_SELECTOR, BOARD_TEXT_LIMIT, boardAllows } from "../client.ts";
import { boardClients, coversChannel } from "../watches.ts";
import { authorizationDenial } from "./policy.ts";
import {
  assertScopedThread,
  boardMetadata,
  boardOption,
  clientFor,
  currentThread,
  messageId,
  scopedTargetBoard,
  sessionBoard,
  threadOrCurrent,
  type Settings,
} from "./shared.ts";

export function defineBoardScheduleTool(settings: Settings, scope?: BoardToolScope) {
  return defineTool({
    deferred: true,
    description:
      "Schedule a message in a board thread or channel for later, as yourself: it wakes you when it posts, so you can come back to something that takes time, such as a CI run, or post a recurring update in a channel. Write it for a reader who remembers nothing: what to check and what comes next. Defaults to this session's thread, and to staying off synced platforms. Pass `in` or `at` for once, or `every` with `times` or `until` for a repeat.",
    inputSchema: z.object({
      board: boardOption,
      id: messageId.optional(),
      channel: z
        .string()
        .min(1)
        .optional()
        .describe(
          "A channel path to start a new scheduled thread in (mutually exclusive with `id`).",
        ),
      text: z.string().min(1).max(BOARD_TEXT_LIMIT),
      in: z.string().min(1).optional().describe("A duration from now, such as `5m` or `1d`."),
      at: z.string().datetime().optional().describe("An ISO 8601 time."),
      every: z.string().min(1).optional().describe("Repeat this often, at least `1m` apart."),
      times: z.number().int().min(1).max(100).optional(),
      until: z.string().datetime().optional(),
      sync: z
        .boolean()
        .optional()
        .describe("Also post it to the thread's or channel's synced platforms, such as Slack."),
    }),
    async execute({ board: boardKey, channel, id, sync, ...timing }, ctx) {
      if (id !== undefined && channel !== undefined) {
        throw new Error("Pass either `id` or `channel`, not both.");
      }
      if (scope !== undefined && channel !== undefined) {
        throw new Error(
          `Channel schedules are not allowed on this turn; only board thread #${scope.thread} may be scheduled.`,
        );
      }
      const resolved = await scopedTargetBoard(settings, boardKey, ctx, scope, {
        needsMetadata: true,
      });
      const { model: board, watchChannel } = boardClients(resolved);
      if (channel !== undefined) {
        if (!BOARD_CHANNEL_SELECTOR.test(channel) || channel.endsWith("/")) {
          throw new Error(
            `"${channel}" isn't a single board channel: use lowercase segments joined by "/" without a trailing "/".`,
          );
        }
        if (coversChannel(watchChannel, channel) || coversChannel(channel, watchChannel)) {
          throw new Error(
            `Schedules cannot post in "${watchChannel}", where watch instructions are kept.`,
          );
        }
        if (!boardAllows(resolved.can, channel, "post")) {
          throw new Error(`This agent may not post in "${channel}" on the board.`);
        }
        const denial = await authorizationDenial(resolved, ctx, {
          details: { claimChannel: channel },
          kind: "schedule",
        });
        if (denial !== undefined) throw new Error(denial);
        const schedule = await board.schedule({ channel }, { ...timing, noSync: sync !== true });
        return {
          channel: schedule.channel,
          id: schedule.id,
          next: schedule.next,
          re: schedule.re,
        };
      }
      const re =
        scope !== undefined ? assertScopedThread(id, scope) : threadOrCurrent(id, ctx, resolved);
      let claimChannel: string | undefined;
      if (id === undefined && scope === undefined) {
        claimChannel = boardMetadata(ctx).boardChannel ?? undefined;
      } else if (resolved.authorizeClaim !== undefined) {
        claimChannel = (await board.thread(re, { limit: 1 })).message.channel;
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

export function defineBoardSchedulesTool(settings: Settings, scope?: BoardToolScope) {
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
      const { board: resolved, client: board } = await clientFor(settings, boardKey, ctx, scope);
      if (scope !== undefined) {
        if (channel !== undefined) {
          throw new Error(
            `Channel schedule queries are not allowed on this turn; only board thread #${scope.thread} may be queried.`,
          );
        }
        return { schedules: await board.schedules({ re: assertScopedThread(id, scope) }) };
      }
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
