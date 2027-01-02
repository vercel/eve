import type { AuthFn } from "eve/channels/auth";
import { defineExtension } from "eve/extension";
import { z } from "zod";

import type {
  BoardAuthorize,
  BoardChannelsAuthorize,
  BoardClaimAuthorize,
  BoardToolAuthorize,
  BoardUnblockAuthorize,
} from "./lib/authorize.ts";
import {
  BOARD_CHANNEL_SELECTOR,
  BOARD_ID_PATTERN,
  BOARD_NAME_PATTERN,
  BOARD_PERMISSIONS,
  isVercelBoardName,
  normalizeBoardName,
} from "./lib/client.ts";
import { isValidBoardRouteBase } from "./lib/route.ts";
import type {
  BoardSessionResolver,
  BoardTargetResolver,
  BoardTenantAccept,
} from "./lib/tenancy.ts";

const fn = <T>() => z.custom<T>((value) => typeof value === "function", "expected a function");

const grant = z.union([z.literal("all"), z.array(z.enum(BOARD_PERMISSIONS)).readonly()]);

const profile = z.union([
  z.string().regex(BOARD_NAME_PATTERN, "a letter, then up to 31 letters, numbers, or hyphens"),
  z.null(),
]);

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
const authorizeClaim = fn<BoardClaimAuthorize>();
const authorizeChannels = fn<BoardChannelsAuthorize>();
const authorizeUnblock = fn<BoardUnblockAuthorize>();
const authorizeTool = fn<BoardToolAuthorize>();
const authFn = fn<AuthFn<Request>>();
const wakeAuth = z.union([authFn, z.array(authFn).readonly()]);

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
  /** Profile override for this board. Defaults to the top-level `profile` or `"eve"`. Pass `null` to act as the deployment principal with no profile. */
  profile: profile.optional(),
  /** What board tools and watches may reach on this board. Defaults to top-level `can` or the deployment's access. */
  can: can.optional(),
  /** Channel that keeps watch instructions on this board. Defaults to top-level `watchChannel` or `"eve-config/watches"`. */
  watchChannel: watchChannel.optional(),
  /** Authorizes watch creation, updates, listing, and removal on this board. Defaults to top-level `authorize`. */
  authorize: authorize.optional(),
  /** Authorizes claiming board tasks (`claim_task`) and scheduling board check-ins (`schedule`) on this board. Defaults to top-level `authorizeClaim`. */
  authorizeClaim: authorizeClaim.optional(),
  /** Authorizes creating board channels (`create_channel`) and granting access to them (`add_channel_users`) on this board. Defaults to top-level `authorizeChannels`; with none set, both tools refuse every caller. */
  authorizeChannels: authorizeChannels.optional(),
  /** Authorizes lifting holds on blocked board tasks (`unblock_task`) on this board. Defaults to top-level `authorizeUnblock`; with none set, `unblock_task` is hidden and refuses every caller. */
  authorizeUnblock: authorizeUnblock.optional(),
  configurers: removedConfigurers,
});

/**
 * Makes the agent a participant on one or more Vercel Boards. By default, every accessible board on
 * the team is discoverable and `General` is used when no board is specified; configure `boards` to
 * override per-board settings. A `boards` map allows only its listed boards unless `"*"` opts in
 * to discovery of every accessible board.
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
      /** The profile the agent writes as on the board. Defaults to `"eve"`. Pass `null` to act as the deployment principal with no profile. */
      profile: profile.optional(),
      /**
       * What the board tools and watches may reach at most, below what the deployment may, such as
       * `{ "intake/": ["read", "post", "react", "label"] }`. Defaults to the deployment's access
       * and acts as the default for discovered and configured boards.
       */
      can: can.optional(),
      /** The channel that keeps watch instructions, outside every watched channel. Defaults to `"eve-config/watches"`. */
      watchChannel: watchChannel.optional(),
      /** Authorizes watch creation, updates, listing, and removal. Defaults to signed-in callers except non-person board actors. */
      authorize: authorize.optional(),
      /** Authorizes claiming board tasks (`claim_task`) and scheduling board check-ins (`schedule`). Defaults to signed-in callers, schedules, and same-board wakes from team members, agents, deployments, or the agent's own scheduled check-ins, rejecting synced external users and CI workflows. */
      authorizeClaim: authorizeClaim.optional(),
      /** Authorizes creating board channels (`create_channel`) and granting access to them (`add_channel_users`). Both act with the deployment's own board authority, so with no callback set they refuse every caller. */
      authorizeChannels: authorizeChannels.optional(),
      /** Authorizes lifting holds on blocked board tasks (`unblock_task`). With no callback set, `unblock_task` is hidden and refuses every caller even when a broad `authorizeTool` callback is configured. */
      authorizeUnblock: authorizeUnblock.optional(),
      /** Decides which `@eve/board` tools are offered on each turn and optionally confines thread-targeted tools to one thread. When omitted, all board tools follow their default visibility; when set, every tool fails closed unless this returns `true` or a valid scope. */
      authorizeTool: authorizeTool.optional(),
      configurers: removedConfigurers,
      /** Stops the agent's final message from being posted as a reply in the waking thread, for agents that reply through the board tools. Typing status, approval cards and failure notices still post. Defaults to `false`. */
      omitReply: z.boolean().optional(),
      /** Optional task label key whose trimmed value supplies the `title` preview in `tasks` default `view: "index"` instead of duplicating it in `labels`. Full labels remain in `view: "full"`. */
      titleLabel: z.string().min(1).optional(),
      /** Base route path for the board wake endpoint (`<route>/wake` or `<route>/:board/wake`). Defaults to `"/eve/v1/board"`. */
      route: z
        .string()
        .min(1)
        .refine(
          isValidBoardRouteBase,
          'an absolute path without parameters or query string, such as "/eve/v1/board"',
        )
        .optional(),
      /** Authentication policy for the board wake routes. Defaults to `none()` so Vercel Board can deliver wakes without credentials. */
      wakeAuth: wakeAuth.optional(),
      /** Applies to every board the deployment serves, whether a single pinned board, configured `boards`, or a tenant board. A board the deployment serves by itself is its own tenant: `resolve` and `session` see its configured board ID or key and its team, and without `resolve` matches follow stored watches. */
      multiTenant: z
        .object({
          /** Adds the wake route `<route>/:team/:board/wake` for boards you don't configure. The route takes no credentials unless `wakeAuth` is set, so it serves only the pairs this returns true for; without `accept` the route doesn't exist. Not available with a pinned `url`, since a tenant board is a Vercel board addressed by ID. */
          accept: fn<BoardTenantAccept>().optional(),
          /** Chooses the sessions for each posted message or ready task instead of looking up a watch; `[]` skips the match. */
          resolve: fn<BoardTargetResolver>().optional(),
          /** Gives a session its current profile and grants, so outbound calls and tools act as that profile only. Its `outgoing` vets each post and reply the session writes. Required for sessions with their own profile: without it, a session that `resolve` or a tenant watch starts can't act, because nothing turns its profile into grants. */
          session: fn<BoardSessionResolver>().optional(),
        })
        .optional(),
      /**
       * Per-board configuration overrides and static boards. Omitting `"*"` (or setting
       * `"*": false`) allows only the listed boards; use `"*"` to also discover team boards, with
       * its fields as fallback defaults for them. Cannot combine with top-level `id`, `name`, or `url`.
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
      const fail = (path: string[], message: string) =>
        ctx.addIssue({ code: "custom", message, path });
      const checkIdConflicts = (
        entry: { readonly id?: string; readonly name?: string; readonly url?: string },
        path: string[],
        prefix: string,
      ) => {
        if (entry.id === undefined) return;
        if (entry.name !== undefined) {
          fail([...path, "id"], `${prefix}combine \`id\` and \`name\`; pass one of them.`);
        }
        if (entry.url !== undefined) {
          fail([...path, "id"], `${prefix}combine \`id\` and \`url\`; pass one of them.`);
        }
      };

      if (value.configurers !== undefined) fail(["configurers"], CONFIGURERS_REMOVED);
      checkIdConflicts(value, [], "Cannot ");
      if (value.multiTenant?.accept !== undefined && value.url !== undefined) {
        fail(
          ["multiTenant", "accept"],
          "Cannot combine `multiTenant.accept` with a pinned `url`: tenant boards are Vercel boards addressed by ID.",
        );
      }
      const needsWatchProfile =
        value.multiTenant?.session !== undefined && value.multiTenant.resolve === undefined;
      if (needsWatchProfile && value.profile === null) {
        fail(
          ["profile"],
          "Cannot combine `profile: null` with `multiTenant.session` unless `multiTenant.resolve` supplies a profile per match.",
        );
      }
      if (value.boards === undefined) return;
      if (value.id !== undefined || value.name !== undefined || value.url !== undefined) {
        fail(
          ["boards"],
          "Cannot combine `boards` with top-level `id`, `name`, or `url`; set those fields on each entry in `boards`.",
        );
      }
      const seenTargets = new Map<string, string>();
      let namedCount = 0;
      let discoveryEnabled = false;
      for (const [key, entry] of Object.entries(value.boards)) {
        if (typeof entry === "boolean") {
          if (key === "*") discoveryEnabled = entry;
          else {
            fail(
              ["boards", key],
              `Only \`boards["*"]\` may be a boolean; configure board "${key}" with an object.`,
            );
          }
          continue;
        }
        if (entry.configurers !== undefined)
          fail(["boards", key, "configurers"], CONFIGURERS_REMOVED);
        if (needsWatchProfile && entry.profile === null) {
          fail(
            ["boards", key, "profile"],
            "Cannot combine `profile: null` with `multiTenant.session` unless `multiTenant.resolve` supplies a profile per match.",
          );
        }
        if (key === "*") {
          discoveryEnabled = true;
          if (entry.id !== undefined || entry.name !== undefined || entry.url !== undefined) {
            fail(
              ["boards", "*"],
              '`boards["*"]` configures the fallback for discovered boards and cannot set `id`, `name`, or `url`.',
            );
          }
          continue;
        }
        if (
          value.multiTenant?.accept !== undefined &&
          entry.id === undefined &&
          entry.url === undefined
        ) {
          fail(
            ["boards", key, "id"],
            "Set `id` on every board you list when `multiTenant.accept` is set, so the tenant route can tell a listed board from an unlisted one.",
          );
        }
        namedCount += 1;
        checkIdConflicts(entry, ["boards", key], `Board "${key}" cannot `);
        let target: string;
        if (entry.url !== undefined) {
          const parsed = new URL(entry.url.trim());
          target = JSON.stringify([
            "url",
            `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}`,
          ]);
        } else if (entry.id !== undefined) {
          target = JSON.stringify(["vercel-id", entry.id]);
        } else {
          const effectiveName = normalizeBoardName(entry.name ?? key).toLowerCase();
          target = JSON.stringify(["vercel", entry.team ?? value.team ?? null, effectiveName]);
        }
        const previous = seenTargets.get(target);
        if (previous !== undefined) {
          fail(
            ["boards", key],
            `boards "${previous}" and "${key}" target the same board; give each entry a distinct \`id\`, \`name\`, \`team\`, or \`url\`.`,
          );
        } else {
          seenTargets.set(target, key);
        }
      }
      if (!discoveryEnabled && namedCount === 0) {
        fail(
          ["boards"],
          'boards without `"*"` (or with `"*": false`) must configure at least one board.',
        );
      }
    }),
});
