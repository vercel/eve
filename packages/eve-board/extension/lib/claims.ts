import { defineState } from "eve/context";
import type { HookDefinition } from "eve/hooks";
import { createLogger } from "eve/internal/channels";

import type { BoardChannelMetadata } from "./board-channel.ts";
import { selectSessionBoard } from "./boards.ts";
import {
  boardAllows,
  boardErrorCode,
  type BoardClaim,
  type BoardClient,
  type BoardSettings,
} from "./client.ts";
import type { BoardSessionRef } from "./tenancy.ts";
import { boardClients } from "./watches.ts";

const log = createLogger("board.claims");

export const CLAIM_LEASE_SECONDS = 3600;
export const CLAIM_WATCH_LABEL = "eve-claim-watch";
export const BOARD_TASK_SETTLEMENT_TAG = "eve.board.task_settlement" as const;
export const BOARD_TASK_SETTLEMENT_TOOL_META = Symbol.for("eve.board.task-settlement-tool");
const RENEW_EVERY_MS = 30_000;
const RECENT_RENEWAL_MS = 60_000;
const SETTLE_ATTEMPTS = 3;
const SETTLE_BACKOFF_MS = 500;
const SETTLEMENTS = new Set<WatchSettlementKind>(["completed", "failed", "blocked"]);
const SETTLE_TOOL = /^(?:.+__)?(?:complete|fail|block)_task$/u;

export type WatchSettlementKind = "completed" | "failed" | "blocked";

export interface BoardTaskSettlementToolMeta {
  readonly settlesWatchClaim: true;
  readonly settlement: WatchSettlementKind;
}

export function tagTaskSettlementTool<T extends object>(
  tool: T,
  settlement: WatchSettlementKind,
): T {
  Object.defineProperty(tool, BOARD_TASK_SETTLEMENT_TOOL_META, {
    enumerable: false,
    value: Object.freeze<BoardTaskSettlementToolMeta>({
      settlement,
      settlesWatchClaim: true,
    }),
  });
  return tool;
}

export function taskSettlementMetaOf(tool: unknown): BoardTaskSettlementToolMeta | undefined {
  if (typeof tool !== "object" || tool === null) return undefined;
  return Reflect.get(tool, BOARD_TASK_SETTLEMENT_TOOL_META) as
    | BoardTaskSettlementToolMeta
    | undefined;
}

export interface SessionBoardClaim {
  readonly board: string;
  readonly team?: string;
  readonly profile?: string;
  readonly channel: string;
  readonly claim: BoardClaim;
}

export function heldSessionRef(
  held: SessionBoardClaim,
  ctx: { readonly channel: { readonly metadata: Readonly<Record<string, unknown>> } },
): BoardSessionRef & { readonly channel: string } {
  const meta = ctx.channel.metadata as Partial<BoardChannelMetadata>;
  return {
    board: held.board,
    channel: held.channel,
    origin: meta.boardOrigin,
    principal: meta.boardPrincipal,
    profile: held.profile,
    team: held.team,
    turn: meta.boardTurn,
  };
}

const sessionClaimState = defineState<SessionBoardClaim | null>("board.claim", () => null);

export function readSessionClaim(): SessionBoardClaim | null {
  return sessionClaimState.get();
}

export function writeSessionClaim(claim: SessionBoardClaim): void {
  sessionClaimState.update(() => claim);
}

export function clearSessionClaim(): void {
  const existing = sessionClaimState.get();
  if (existing !== null) stopClaimRenewal(existing.claim.token);
  sessionClaimState.update(() => null);
}

export interface ClaimSlot {
  get(): BoardClaim | null;
  set(claim: BoardClaim | null): void;
}

export interface BoardSettlement {
  readonly settled: "completed" | "failed" | "blocked" | "released";
  readonly task: string;
  readonly result?: string;
  readonly reason?: string;
  readonly kind?: string;
}

export interface TaggedBoardSettlement extends BoardSettlement {
  readonly _eveBoardSettlement: typeof BOARD_TASK_SETTLEMENT_TAG;
}

export function tagBoardSettlement<T extends BoardSettlement>(
  settlement: T,
): T & { readonly _eveBoardSettlement: typeof BOARD_TASK_SETTLEMENT_TAG } {
  return { ...settlement, _eveBoardSettlement: BOARD_TASK_SETTLEMENT_TAG };
}

export function settlementOf(
  output: unknown,
  taskId: string,
  capability: { readonly kind: string; readonly name?: string; readonly tool?: unknown },
): BoardSettlement | undefined {
  if (capability.kind !== "tool") return undefined;
  const meta = taskSettlementMetaOf(capability.tool);
  const allowedTool =
    meta?.settlesWatchClaim === true ||
    (capability.name !== undefined && SETTLE_TOOL.test(capability.name));
  if (!allowedTool) return undefined;
  if (typeof output !== "object" || output === null) return undefined;
  const record = output as Partial<TaggedBoardSettlement>;
  if (record._eveBoardSettlement !== BOARD_TASK_SETTLEMENT_TAG) return undefined;
  if (record.task !== taskId || !SETTLEMENTS.has(record.settled as WatchSettlementKind)) {
    return undefined;
  }
  if (meta !== undefined && record.settled !== meta.settlement) return undefined;
  return {
    settled: record.settled as BoardSettlement["settled"],
    task: record.task,
    ...(record.result !== undefined && { result: record.result }),
    ...(record.reason !== undefined && { reason: record.reason }),
    ...(record.kind !== undefined && { kind: record.kind }),
  };
}

function temporaryBoardFailure(error: unknown): boolean {
  const status = (error as { readonly status?: unknown } | null)?.status;
  return typeof status !== "number" || status === 429 || status >= 500;
}

function claimDue(claim: BoardClaim, now = Date.now()): boolean {
  return Date.parse(claim.until) - now < (CLAIM_LEASE_SECONDS * 1000) / 3;
}

function renewedRecently(claim: BoardClaim, now = Date.now()): boolean {
  return Date.parse(claim.until) - now > CLAIM_LEASE_SECONDS * 1000 - RECENT_RENEWAL_MS;
}

async function renewClaim(client: BoardClient, claim: BoardClaim): Promise<BoardClaim | null> {
  try {
    return { ...claim, until: await client.held(claim).renew(CLAIM_LEASE_SECONDS) };
  } catch (error) {
    if (boardErrorCode(error) === "claim_lost") {
      log.warn("board task claim was lost; the agent no longer holds the task", {
        task: claim.taskId,
      });
      return null;
    }
    logError("board task renewal failed", error, { task: claim.taskId });
    return claim;
  }
}

interface ClaimRenewal {
  readonly calls: Set<string>;
  claim: BoardClaim | null;
  renewing: boolean;
  timer?: ReturnType<typeof setInterval>;
}

const renewals = new Map<string, ClaimRenewal>();

export function renewClaimDuringCall(
  client: () => BoardClient | Promise<BoardClient>,
  claim: BoardClaim | null,
  callId: string,
): void {
  if (claim == null) return;
  const running = renewals.get(claim.token);
  if (running !== undefined) {
    running.calls.add(callId);
    return;
  }
  const renewal: ClaimRenewal = { calls: new Set([callId]), claim, renewing: false };
  renewal.timer = setInterval(async () => {
    if (renewal.renewing || renewal.claim === null || !claimDue(renewal.claim)) return;
    renewal.renewing = true;
    try {
      let resolved: BoardClient;
      try {
        resolved = await client();
      } catch (error) {
        if (boardErrorCode(error) !== undefined) return;
        log.warn("board task claim's board is no longer configured; dropping renewal", {
          error,
          task: renewal.claim.taskId,
        });
        renewal.claim = null;
        return;
      }
      renewal.claim = await renewClaim(resolved, renewal.claim);
    } finally {
      renewal.renewing = false;
    }
    if (renewal.claim === null) clearInterval(renewal.timer);
  }, RENEW_EVERY_MS);
  renewal.timer.unref?.();
  renewals.set(claim.token, renewal);
}

export function stopClaimRenewal(token: string): void {
  clearInterval(renewals.get(token)?.timer);
  renewals.delete(token);
}

export function endClaimRenewal(slot: ClaimSlot, callId?: string): void {
  const token = slot.get()?.token;
  const renewal = token === undefined ? undefined : renewals.get(token);
  if (token === undefined || renewal === undefined) return;
  if (callId !== undefined) renewal.calls.delete(callId);
  slot.set(renewal.claim);
  if (callId === undefined || renewal.calls.size === 0 || renewal.claim === null) {
    stopClaimRenewal(token);
  }
}

export async function keepClaimInSlot(client: BoardClient, slot: ClaimSlot): Promise<void> {
  const claim = slot.get();
  if (claim != null && claimDue(claim)) await renewSlot(client, slot);
}

export async function renewClaimBeforeTask(client: BoardClient, slot: ClaimSlot): Promise<void> {
  const claim = slot.get();
  if (claim != null && !renewedRecently(claim)) await renewSlot(client, slot);
}

async function renewSlot(client: BoardClient, slot: ClaimSlot): Promise<void> {
  const claim = slot.get();
  if (claim == null) return;
  const renewed = await renewClaim(client, claim);
  slot.set(renewed);
  if (renewed === null) stopClaimRenewal(claim.token);
}

export async function settleClaim(
  client: BoardClient,
  claim: BoardClaim,
  settlement: BoardSettlement,
): Promise<{ readonly claimLost?: boolean; readonly errorId?: string; readonly problem?: string }> {
  const held = client.held(claim);
  const verb =
    settlement.settled === "released"
      ? `release task #${claim.taskId}`
      : `mark task #${claim.taskId} ${settlement.settled}`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      if (settlement.settled === "completed") await held.complete(settlement.result);
      else if (settlement.settled === "failed") await held.fail(settlement.reason ?? "Failed.");
      else if (settlement.settled === "released") await held.release();
      else await held.block(settlement.reason ?? "Needs a person.", { kind: settlement.kind });
      return {};
    } catch (error) {
      if (boardErrorCode(error) === "claim_lost") {
        return {
          claimLost: true,
          problem: `eve couldn't ${verb}: its claim ended before the agent settled it.`,
        };
      }
      const id = logError("board task settlement failed", error, { attempt, task: claim.taskId });
      if (temporaryBoardFailure(error) && attempt < SETTLE_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, attempt * SETTLE_BACKOFF_MS));
        continue;
      }
      return {
        errorId: id,
        problem: `eve couldn't ${verb} on the board (error id ${id}). Its claim runs out within the hour, and the task goes back to the queue.`,
      };
    }
  }
}

function sessionSlot(): ClaimSlot {
  return {
    get: () => sessionClaimState.get()?.claim ?? null,
    set: (claim) => {
      sessionClaimState.update((current) =>
        current === null || claim === null ? null : { ...current, claim },
      );
    },
  };
}

export async function heldTaskClient(
  settings: BoardSettings,
  held: BoardSessionRef & { readonly channel: string | null },
): Promise<BoardClient> {
  const resolved = await selectSessionBoard(settings, undefined, held);
  if (
    held.channel === null ||
    !boardAllows(resolved.can, held.channel, "read") ||
    !boardAllows(resolved.can, held.channel, "label")
  ) {
    throw new Error(
      `This session may no longer work tasks in "${held.channel ?? "this thread"}" on the board.`,
    );
  }
  return boardClients(resolved).deployment;
}

export function createBoardClaimsHook(settings: () => BoardSettings): HookDefinition {
  const resolveClient = async (
    held: SessionBoardClaim,
    ref: ReturnType<typeof heldSessionRef>,
  ): Promise<BoardClient | null> => {
    const boardKey = held.board;
    try {
      return await heldTaskClient(settings(), ref);
    } catch (error) {
      if (boardErrorCode(error) !== undefined) {
        log.warn("couldn't resolve the held task's board; keeping the claim", {
          board: boardKey,
          error,
        });
        return null;
      }
      log.warn(
        "board task claim's board is gone or its grants were withdrawn; clearing the session claim",
        {
          board: boardKey,
          error,
        },
      );
      clearSessionClaim();
      return null;
    }
  };

  return {
    events: {
      async "turn.started"(_event, ctx) {
        const held = readSessionClaim();
        if (held === null) return;
        const client = await resolveClient(held, heldSessionRef(held, ctx));
        if (client !== null) await keepClaimInSlot(client, sessionSlot());
      },
      async "call.requested"(_event, ctx) {
        const held = readSessionClaim();
        if (held === null) return;
        const client = await resolveClient(held, heldSessionRef(held, ctx));
        if (client !== null) await keepClaimInSlot(client, sessionSlot());
      },
      async "call.started"(event, ctx) {
        const held = readSessionClaim();
        if (held === null) return;
        const ref = heldSessionRef(held, ctx);
        if (event.data.taskId === undefined) {
          if ((await resolveClient(held, ref)) === null) return;
          renewClaimDuringCall(
            () => heldTaskClient(settings(), ref),
            held.claim,
            event.data.callId,
          );
        } else {
          const client = await resolveClient(held, ref);
          if (client !== null) await renewClaimBeforeTask(client, sessionSlot());
        }
      },
      async "call.settled"(event, ctx) {
        endClaimRenewal(sessionSlot(), event.data.callId);
        const held = readSessionClaim();
        if (held === null) return;
        const client = await resolveClient(held, heldSessionRef(held, ctx));
        if (client !== null) await keepClaimInSlot(client, sessionSlot());
      },
      "turn.settled"() {
        endClaimRenewal(sessionSlot());
      },
    },
  };
}

function logError(message: string, error: unknown, fields: Record<string, unknown> = {}): string {
  const errorId = crypto.randomUUID();
  log.error(message, { ...fields, error, errorId });
  return errorId;
}
