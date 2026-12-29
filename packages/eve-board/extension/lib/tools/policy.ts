import { createLogger } from "eve/internal/channels";
import type { ToolContext } from "eve/tools";

import type {
  BoardAuthorizeAction,
  BoardAuthorizeRequest,
  BoardChannelsAuthorizeAction,
  BoardChannelsAuthorizeRequest,
  BoardClaimAuthorizeRequest,
} from "../authorize.ts";
import { matchesBoard, type ResolvedBoardConfig } from "../boards.ts";
import { boardClients } from "../watches.ts";
import { targetBoard, type Settings } from "./shared.ts";

const log = createLogger("board.tools");
const TRUSTED_CLAIM_ACTOR_KINDS = new Set(["person", "agent", "deployment"]);

export type BoardAuthorizationPolicy =
  | {
      readonly kind: "watch";
      readonly action: BoardAuthorizeAction;
      readonly details?: Pick<BoardAuthorizeRequest, "channel" | "claimChannel" | "watchId">;
    }
  | {
      readonly kind: "channels";
      readonly action: BoardChannelsAuthorizeAction;
      readonly details?: Pick<BoardChannelsAuthorizeRequest, "channel" | "patterns">;
    }
  | {
      readonly kind: "claim";
      readonly details?: Pick<BoardClaimAuthorizeRequest, "claimChannel" | "taskId">;
    }
  | {
      readonly kind: "schedule";
      readonly details?: Pick<BoardClaimAuthorizeRequest, "claimChannel">;
    }
  | {
      readonly kind: "unblock";
      readonly details: { readonly taskId: string };
    };

export async function authorizationDenial(
  board: ResolvedBoardConfig,
  ctx: ToolContext,
  policy: BoardAuthorizationPolicy,
): Promise<string | undefined> {
  const caller = ctx.session.auth?.current ?? null;
  const denied =
    policy.kind === "watch"
      ? "You are not authorized to manage board watches on this agent."
      : policy.kind === "channels"
        ? "You are not authorized to create board channels or change who can access them on this agent."
        : policy.kind === "schedule"
          ? "You are not authorized to schedule board check-ins on this agent."
          : policy.kind === "unblock"
            ? "You are not authorized to unblock board tasks on this agent."
            : "You are not authorized to claim board tasks on this agent.";
  const baseRequest = {
    auth: caller,
    board: board.key,
    ...(board.name !== undefined && { boardName: board.name }),
    ...(board.team !== undefined && { team: board.team }),
  };
  if (policy.kind === "unblock") {
    if (board.authorizeUnblock === undefined) {
      return "Lifting a hold on a board task requires an explicit `authorizeUnblock` callback on the board extension.";
    }
    try {
      const allowed =
        (await board.authorizeUnblock({
          ...baseRequest,
          taskId: policy.details.taskId,
        })) === true;
      return allowed ? undefined : denied;
    } catch (error) {
      log.error("board unblock authorization callback failed", {
        board: board.key,
        error,
        errorId: crypto.randomUUID(),
        taskId: policy.details.taskId,
      });
      return denied;
    }
  }
  if (policy.kind === "channels") {
    if (board.authorizeChannels === undefined) {
      return "Creating board channels and changing who can access them uses this deployment's own board authority, so it needs an `authorizeChannels` callback that checks the requester. Configure `authorizeChannels` on the board extension to allow it.";
    }
    try {
      const allowed =
        (await board.authorizeChannels({
          ...baseRequest,
          action: policy.action,
          ...policy.details,
        })) === true;
      return allowed ? undefined : denied;
    } catch (error) {
      log.error("board channel authorization callback failed", {
        action: policy.action,
        board: board.key,
        error,
        errorId: crypto.randomUUID(),
      });
      return denied;
    }
  }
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

export async function authorizingWatch(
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

export async function authorizingChannels(
  settings: Settings,
  board: string | undefined,
  action: BoardChannelsAuthorizeAction,
  ctx: ToolContext,
  details?: Pick<BoardChannelsAuthorizeRequest, "channel" | "patterns">,
) {
  const resolved = await targetBoard(settings, board, ctx, { needsMetadata: true });
  const denial = await authorizationDenial(resolved, ctx, { action, details, kind: "channels" });
  if (denial !== undefined) throw new Error(denial);
  return boardClients(resolved).model;
}

export async function authorizingUnblock(
  settings: Settings,
  board: string | undefined,
  taskId: string,
  ctx: ToolContext,
) {
  const resolved = await targetBoard(settings, board, ctx, { needsMetadata: true });
  const denial = await authorizationDenial(resolved, ctx, {
    details: { taskId },
    kind: "unblock",
  });
  if (denial !== undefined) throw new Error(denial);
  return boardClients(resolved).model;
}
