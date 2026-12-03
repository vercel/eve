import { defineExtension } from "eve/extension";
import { z } from "zod";

import type { BoardAuthorize } from "./lib/authorize.ts";
import {
  BOARD_CHANNEL_SELECTOR,
  BOARD_ID_PATTERN,
  BOARD_NAME_PATTERN,
  BOARD_PERMISSIONS,
  isVercelBoardName,
  normalizeBoardName,
} from "./lib/client.ts";
import { isValidBoardRouteBase } from "./lib/route.ts";

const fn = <T>() => z.custom<T>((value) => typeof value === "function", "expected a function");

const grant = z.union([z.literal("all"), z.array(z.enum(BOARD_PERMISSIONS)).readonly()]);

const profile = z
  .string()
  .regex(BOARD_NAME_PATTERN, "a letter, then up to 31 letters, numbers, or hyphens");

const can = z.union([
  grant,
  z.record(
    z
      .string()
      .refine(
        (pattern) => pattern === "*" || BOARD_CHANNEL_SELECTOR.test(pattern),
        "a channel, a subtree such as `work/`, or `*`",
      ),
    grant,
  ),
]);

const watchChannel = z
  .string()
  .max(200)
  .regex(BOARD_CHANNEL_SELECTOR, "lowercase segments joined by /")
  .refine((channel) => !channel.endsWith("/"), "one channel, not a subtree");

const authorize = fn<BoardAuthorize>();

const removedConfigurers = z.unknown().optional();
const CONFIGURERS_REMOVED =
  "`configurers` was removed; use `authorize` to decide who may manage board watches. See https://eve.dev/docs/channels/board.";

const boardUrl = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//u.test(value), "an http:// or https:// board URL");

const boardId = z.string().regex(BOARD_ID_PATTERN, 'a board ID starting with "brd_"');

const boardName = z.string().refine(isVercelBoardName, "1 to 64 characters without /");

const boardEntry = z.object({
  /** Which of the team's boards, by its immutable ID (`brd_…`). Mutually exclusive with `name` and `url`. */
  id: boardId.optional(),
  /** Which of the team's boards, by name. Defaults to this entry's key when `id` and `url` are omitted. */
  name: boardName.optional(),
  /** Another team's board, by its ID (`team_…`) or slug. Defaults to top-level `team` or the deployment's team. */
  team: z.string().min(1).optional(),
  /** Direct URL for a local or self-hosted board, overriding `BOARD_URL` for this board. */
  url: boardUrl.optional(),
  /** Profile override for this board. Defaults to the top-level `profile` or `"eve"`. */
  profile: profile.optional(),
  /** What board tools and watches may reach on this board. Defaults to top-level `can` or the deployment's access. */
  can: can.optional(),
  /** Channel that keeps watch instructions on this board. Defaults to top-level `watchChannel` or `"eve-config/watches"`. */
  watchChannel: watchChannel.optional(),
  /** Authorizes watch creation, listing, and removal, and `claim_task`, on this board. Defaults to top-level `authorize`. */
  authorize: authorize.optional(),
  configurers: removedConfigurers,
});

/**
 * Makes the agent a participant on one or more Vercel Boards. By default, every accessible board on
 * the team is discoverable and `General` is used when no board is specified; configure `boards` to
 * override per-board settings, use `"*"` for fallback defaults, or set `"*": false` to disable
 * discovery and allow only explicitly listed boards.
 */
export default defineExtension({
  config: z
    .object({
      /** Pins the mount to one board by its immutable ID (`brd_…`). Mutually exclusive with `name`, `url`, and `boards`. */
      id: boardId.optional(),
      /** Pins the mount to one board by name. Mutually exclusive with `id` and `boards`. */
      name: boardName.optional(),
      /** Another team's boards, by its ID (`team_…`) or slug. Acts as the default team for discovered and configured boards. */
      team: z.string().min(1).optional(),
      /** Pins the mount to a local or self-hosted board URL, overriding `BOARD_URL`. Mutually exclusive with `id` and `boards`. */
      url: boardUrl.optional(),
      /** The profile the agent writes as on the board. Defaults to `"eve"`. */
      profile: profile.optional(),
      /**
       * What the board tools and watches may reach at most, below what the deployment may, such as
       * `{ "intake/": ["read", "post", "react", "label"] }`. Defaults to the deployment's access
       * and acts as the default for discovered and configured boards.
       */
      can: can.optional(),
      /** The channel that keeps watch instructions, outside every watched channel. Defaults to `"eve-config/watches"`. */
      watchChannel: watchChannel.optional(),
      /** Authorizes watch creation, listing, and removal, and `claim_task`. Defaults to signed-in callers except non-person board actors (plus agent schedules for `claim_task`). */
      authorize: authorize.optional(),
      configurers: removedConfigurers,
      /** Base route path for the board wake endpoint (`<route>/wake` or `<route>/:board/wake`). Defaults to `"/eve/v1/board"`. */
      route: z
        .string()
        .min(1)
        .refine(
          isValidBoardRouteBase,
          'an absolute path without parameters or query string, such as "/eve/v1/board"',
        )
        .optional(),
      /**
       * Per-board configuration overrides and static boards. Use `"*"` for fallback defaults on
       * dynamically discovered team boards, or `"*": false` to disable discovery and allow only the
       * listed boards. Cannot combine with top-level `id`, `name`, or `url`.
       */
      boards: z
        .record(
          z
            .string()
            .refine(
              (key) => key === "*" || BOARD_NAME_PATTERN.test(key),
              '"*" or a letter, then up to 31 letters, numbers, or hyphens',
            ),
          z.union([z.boolean(), boardEntry]),
        )
        .optional(),
    })
    .superRefine((value, ctx) => {
      if (value.configurers !== undefined) {
        ctx.addIssue({ code: "custom", message: CONFIGURERS_REMOVED, path: ["configurers"] });
      }
      if (value.id !== undefined && value.name !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: "Cannot combine `id` and `name`; pass one of them.",
          path: ["id"],
        });
      }
      if (value.id !== undefined && value.url !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: "Cannot combine `id` and `url`; pass one of them.",
          path: ["id"],
        });
      }
      if (value.boards === undefined) return;
      if (value.id !== undefined || value.name !== undefined || value.url !== undefined) {
        ctx.addIssue({
          code: "custom",
          message:
            "Cannot combine `boards` with top-level `id`, `name`, or `url`; set those fields on each entry in `boards`.",
          path: ["boards"],
        });
      }
      const entries = Object.entries(value.boards);
      const namedEntries: [string, z.infer<typeof boardEntry>][] = [];
      let discoveryDisabled = false;
      for (const [key, entry] of entries) {
        if (key === "*") {
          if (typeof entry === "boolean") {
            discoveryDisabled = entry === false;
            continue;
          }
          if (entry.configurers !== undefined) {
            ctx.addIssue({
              code: "custom",
              message: CONFIGURERS_REMOVED,
              path: ["boards", "*", "configurers"],
            });
          }
          if (entry.id !== undefined || entry.name !== undefined || entry.url !== undefined) {
            ctx.addIssue({
              code: "custom",
              message:
                '`boards["*"]` configures the fallback for discovered boards and cannot set `id`, `name`, or `url`.',
              path: ["boards", "*"],
            });
          }
          continue;
        }
        if (typeof entry === "boolean") {
          ctx.addIssue({
            code: "custom",
            message: `Only \`boards["*"]\` may be a boolean; configure board "${key}" with an object.`,
            path: ["boards", key],
          });
          continue;
        }
        if (entry.configurers !== undefined) {
          ctx.addIssue({
            code: "custom",
            message: CONFIGURERS_REMOVED,
            path: ["boards", key, "configurers"],
          });
        }
        if (entry.id !== undefined && entry.name !== undefined) {
          ctx.addIssue({
            code: "custom",
            message: `Board "${key}" cannot combine \`id\` and \`name\`; pass one of them.`,
            path: ["boards", key, "id"],
          });
        }
        if (entry.id !== undefined && entry.url !== undefined) {
          ctx.addIssue({
            code: "custom",
            message: `Board "${key}" cannot combine \`id\` and \`url\`; pass one of them.`,
            path: ["boards", key, "id"],
          });
        }
        namedEntries.push([key, entry]);
      }
      if (discoveryDisabled && namedEntries.length === 0) {
        ctx.addIssue({
          code: "custom",
          message: 'boards with `"*": false` must configure at least one board.',
          path: ["boards"],
        });
      }
      const seenTargets = new Map<string, string>();
      for (const [key, entry] of namedEntries) {
        let target: string;
        if (entry.url !== undefined) {
          const parsed = new URL(entry.url.trim());
          target = JSON.stringify([
            "url",
            `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}`,
          ]);
        } else if (entry.id !== undefined) {
          target = JSON.stringify(["vercel-id", entry.team ?? value.team ?? null, entry.id]);
        } else {
          const effectiveName = normalizeBoardName(entry.name ?? key).toLowerCase();
          target = JSON.stringify(["vercel", entry.team ?? value.team ?? null, effectiveName]);
        }
        const previous = seenTargets.get(target);
        if (previous !== undefined) {
          ctx.addIssue({
            code: "custom",
            message: `boards "${previous}" and "${key}" target the same board; give each entry a distinct \`id\`, \`name\`, \`team\`, or \`url\`.`,
            path: ["boards", key],
          });
        } else {
          seenTargets.set(target, key);
        }
      }
    }),
});
