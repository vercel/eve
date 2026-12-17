import { defineTool, type ToolContext } from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";

import { resolveBoards, type ResolvedBoardConfig } from "../boards.ts";
import { BOARD_TEXT_LIMIT, type BoardClient } from "../client.ts";
import {
  boardClients,
  checkWatchScope,
  createWatch,
  listWatches,
  removeWatch,
  tailOf,
  updateWatch,
  WATCH_ID_PATTERN,
  watchIdOf,
  type BoardWatchAction,
} from "../watches.ts";
import {
  listStoredWatches,
  removeStoredWatch,
  saveStoredWatch,
  type StoredWatchScope,
} from "../stored-watches.ts";
import { authorizationDenial, authorizingWatch } from "./policy.ts";
import { boardMetadata, boardOption, sessionBoard, type Settings } from "./shared.ts";

function storedScope(
  settings: Settings,
  config: ResolvedBoardConfig,
  client: BoardClient,
  ctx: ToolContext,
): StoredWatchScope | undefined {
  const store = settings().multiTenant?.watches;
  if (store === undefined || config.tenant === undefined) return undefined;
  const { boardPrincipal, boardProfile } = boardMetadata(ctx);
  const owner = boardPrincipal?.actor;
  if (owner === undefined) {
    throw new Error("This session has no verified Board caller, so it can't manage watches.");
  }
  return {
    client,
    owner,
    ...(boardProfile != null && { profile: boardProfile }),
    routeBase: config.registrationRouteBase,
    store,
    tenant: config.tenant,
  };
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

/** Creates a watch, or updates an existing watch in place when `id` is provided. */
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
        .regex(WATCH_ID_PATTERN)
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
      const stored = storedScope(settings, config, deployment, ctx);
      checkWatchScope({
        action,
        can: config.can,
        channel: filter.channel,
        watchChannel: stored === undefined ? watchChannel : undefined,
      });
      const input = {
        action,
        boardKey: config.key,
        client: deployment,
        id: id ?? watchIdOf(ctx.session.id, ctx.callId),
        instructions,
        routeBase: config.registrationRouteBase,
        tail: tailOf(filter),
        watchChannel,
      };
      const watch =
        stored !== undefined
          ? await saveStoredWatch(stored, { ...input, mustExist: id !== undefined })
          : await (id !== undefined ? updateWatch(input) : createWatch(input));
      return config.shorthand
        ? { action: watch.action, id: watch.id, tail: watch.tail }
        : { action: watch.action, board: config.key, id: watch.id, tail: watch.tail };
    },
  });
}

/** Lists the agent's watches. */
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
        const stored = storedScope(() => currentSettings, config, deployment, ctx);
        const watches =
          stored !== undefined
            ? await listStoredWatches(stored, details === true)
            : await listWatches({ client: deployment, details: details === true, watchChannel });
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

/** Removes a watch. */
export function defineBoardUnwatchTool(settings: Settings) {
  return defineTool({
    approval: always(),
    deferred: true,
    description:
      "Stop a board watch by its ID: it no longer wakes you, and your other watches keep running.",
    inputSchema: z.object({
      board: boardOption,
      id: z.string().regex(WATCH_ID_PATTERN).describe("The watch's ID, such as `w-7k3p2q`."),
    }),
    async execute({ board: boardKey, id }, ctx) {
      const { config, deployment, watchChannel } = await authorizingWatch(
        settings,
        boardKey,
        "unwatch",
        ctx,
        { watchId: id },
      );
      const stored = storedScope(settings, config, deployment, ctx);
      if (stored !== undefined) return await removeStoredWatch(stored, id);
      return await removeWatch({
        boardKey: config.key,
        client: deployment,
        id,
        routeBase: config.registrationRouteBase,
        watchChannel,
      });
    },
  });
}
