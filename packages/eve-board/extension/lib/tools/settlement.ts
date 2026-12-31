import type { ToolContext } from "eve/tools";

import {
  clearSessionClaim,
  heldTaskClient,
  keepsClaim,
  readSessionClaim,
  settleClaim,
  stopClaimRenewal,
  tagBoardSettlement,
  type WatchSettlementKind,
} from "../claims.ts";
import type { BoardClient } from "../client.ts";
import { boardMetadata, type Settings } from "./shared.ts";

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
  settled: WatchSettlementKind,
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
  let client: BoardClient;
  try {
    client = await heldTaskClient(settings(), held);
  } catch (error) {
    if (!keepsClaim(error)) clearSessionClaim();
    throw error;
  }
  const { claimLost, errorId, problem } = await settleClaim(
    client,
    held.claim,
    { settled, task: held.claim.taskId, ...details },
    held.profile,
  );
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
  const result = await settleSessionTask(settings, settled, details);
  if (result !== undefined) return result;
  const task = heldClaim(ctx);
  const { board, boardProfile, boardTask, boardTeam, boardWatch } = boardMetadata(ctx);
  if (settled === "released" && boardWatch != null) {
    throw new Error(
      `Task #${task} came from this agent's claim watch, which would claim it straight back. Settle it with \`complete_task\`, \`block_task\`, or \`fail_task\`.`,
    );
  }
  await heldTaskClient(settings(), {
    board,
    channel: boardTask?.channel ?? null,
    profile: boardProfile,
    team: boardTeam,
  });
  return tagBoardSettlement({ settled, task, ...details });
}
