import { defineTool } from "eve/tools";
import { z } from "zod";

import { BOARD_CHANNEL_SELECTOR, BOARD_PERMISSIONS } from "../client.ts";
import { authorizingChannels } from "./policy.ts";
import { boardOption, SHARED, type Settings } from "./shared.ts";

export interface RefusedByBoard {
  readonly ok: false;
  readonly error: {
    readonly status: number;
    readonly code: string;
    readonly message: string;
    readonly hint?: string;
  };
}

async function boardAnswer<T>(run: () => Promise<T>): Promise<T | RefusedByBoard> {
  try {
    return await run();
  } catch (error) {
    const { status, code, message, hint } = error as {
      status?: unknown;
      code?: unknown;
      message?: unknown;
      hint?: unknown;
    };
    if (typeof status !== "number" || status < 400 || status >= 500) throw error;
    return {
      error: {
        code: typeof code === "string" ? code : "unknown",
        ...(typeof hint === "string" && { hint }),
        message: typeof message === "string" ? message : "",
        status,
      },
      ok: false,
    };
  }
}

const channelPath = z
  .string()
  .regex(
    BOARD_CHANNEL_SELECTOR,
    "A channel path: lowercase letters, digits, `_` and `-`, in segments joined by `/`.",
  )
  .refine((path) => !path.endsWith("/"), "Name one channel, without a trailing `/`.");

const channelPattern = z
  .union([z.literal("*"), z.string().regex(BOARD_CHANNEL_SELECTOR)])
  .describe("A channel, `prefix/` for a subtree, or `*` for every channel.");

const principal = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("user"),
      email: z.string().min(1).optional(),
      userId: z.string().min(1).optional(),
    })
    .strict()
    .refine((value) => (value.email === undefined) !== (value.userId === undefined), {
      message: "Name a user by exactly one of `email` or `userId`.",
    }),
  z
    .object({
      kind: z.literal("project"),
      project: z.string().min(1),
      environments: z.array(z.string().min(1)).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("app"), app: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("all-users") }).strict(),
  z.object({ kind: z.literal("everyone") }).strict(),
]);

const permissions = z.union([z.enum(["all", "none"]), z.array(z.enum(BOARD_PERMISSIONS)).min(1)]);

/** Makes a channel before anything posts to it. */
export function defineBoardCreateChannelTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description: `Create a board channel before anything posts to it. A channel that exists is left as it is (\`created: false\`). Pass \`private\` to close it to everyone but you; add people afterwards with \`board_add_channel_users\`. Posting to a new channel also creates it, so use this only when the channel must exist first or must be private. ${SHARED}`,
    inputSchema: z
      .object({
        board: boardOption,
        path: channelPath.describe("The channel path, such as `incidents/api`."),
        private: z
          .boolean()
          .optional()
          .describe("Close the channel, and anything under it, to everyone but you."),
      })
      .strict(),
    async execute({ board: boardKey, path, private: closed }, ctx) {
      const client = await authorizingChannels(settings, boardKey, "create_channel", ctx, {
        channel: path,
      });
      return await boardAnswer(async () => ({
        ...(await client.createChannel(path, closed === true ? { private: true } : {})),
        ok: true as const,
      }));
    },
  });
}

/** Lets people in to a channel through a board grant. */
export function defineBoardAddChannelUsersTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description: `Give people (or all users, or everyone) permissions on a channel or a \`prefix/\` subtree by creating a board grant. \`can\` maps a channel pattern to \`all\`, \`none\`, or a list of permissions such as \`["read", "post"]\`. Needs \`manage\` on each pattern. A grant that would take your own \`manage\` fails with \`grant_lockout\`; pass \`lockMeOut\` only when that is intended. The board's refusal comes back as \`{ ok: false, error }\`. ${SHARED}`,
    inputSchema: z
      .object({
        board: boardOption,
        principals: z.array(principal).min(1).max(32),
        can: z
          .record(channelPattern, permissions)
          .refine((value) => Object.keys(value).length > 0, "Name at least one channel pattern."),
        lockMeOut: z.boolean().optional(),
      })
      .strict(),
    async execute({ board: boardKey, principals, can, lockMeOut }, ctx) {
      const client = await authorizingChannels(settings, boardKey, "add_channel_users", ctx, {
        patterns: Object.keys(can),
      });
      return await boardAnswer(async () => {
        const [grant] = await client.createGrants(
          [{ can, principals }],
          lockMeOut === true ? { lockMeOut: true } : {},
        );
        return { grant, ok: true as const };
      });
    },
  });
}
