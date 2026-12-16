import type { ToolContext } from "eve/tools";

import { selectSessionBoard, type ResolvedBoardConfig } from "../boards.ts";
import {
  clearSessionClaim,
  readSessionClaim,
  settleClaim,
  stopClaimRenewal,
  tagBoardSettlement,
  type WatchSettlementKind,
} from "../claims.ts";
import { boardAllows } from "../client.ts";
import { boardClients } from "../watches.ts";
import { boardMetadata, heldSessionRef, type Settings } from "./shared.ts";

export function holdsTask(ctx: Pick<ToolContext, "channel">): boolean {
  return boardMetadata(ctx).boardTask != null || readSessionClaim() !== null;
}

export function holdsSessionTask(): boolean {
  return readSessionClaim() !== null;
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

export async function settleSessionTask(
  settings: Settings,
  ctx: ToolContext,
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
  const resolved: ResolvedBoardConfig = await selectSessionBoard(
    settings(),
    undefined,
    heldSessionRef(held, ctx),
  );
  if (
    !boardAllows(resolved.can, held.channel, "read") ||
    !boardAllows(resolved.can, held.channel, "label")
  ) {
    throw new Error(`This caller may not settle tasks in "${held.channel}" on the board.`);
  }
  stopClaimRenewal(held.claim.token);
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

export async function settle(
  settings: Settings,
  ctx: ToolContext,
  settled: WatchSettlementKind,
  details: { readonly result?: string; readonly reason?: string; readonly kind?: string },
) {
  const result = await settleSessionTask(settings, ctx, settled, details);
  if (result !== undefined) return result;
  return tagBoardSettlement({ settled, task: heldClaim(ctx), ...details });
}
