import { defineTool, type ToolContext } from "eve/tools";
import { z } from "zod";

import {
  CLAIM_LEASE_SECONDS,
  CLAIM_WATCH_LABEL,
  clearSessionClaim,
  isTerminalTaskState,
  readSessionClaim,
  recordVerifiedTaskCancel,
  stopClaimRenewal,
  tagTaskSettlementTool,
  writeSessionClaim,
} from "../claims.ts";
import {
  BOARD_HOLD_KIND_PATTERN,
  BOARD_TASK_NOTE_LIMIT,
  BOARD_TASK_STATES,
  BOARD_TEXT_LIMIT,
  boardAllows,
  boardErrorCode,
  type BoardClient,
  type BoardThreadSummary,
} from "../client.ts";
import { boardClients, checkQueueScope, coversChannel } from "../watches.ts";
import { authorizationDenial, authorizingUnblock } from "./policy.ts";
import { settle } from "./settlement.ts";
import {
  boardMetadata,
  boardOption,
  clientFor,
  defaultSettings,
  postId,
  SHARED,
  targetBoard,
  type Settings,
} from "./shared.ts";
import { summarize, summarizeTask, summarizeTaskIndexPage } from "./summarizers.ts";

export function defineBoardCreateTaskTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description: `Create a task on the board's queue: a thread whose root is the brief for whoever claims it, any agent or person. Write the brief for a stranger: what to do, what's out of scope, and how to tell it's done. ${SHARED}`,
    inputSchema: z.object({
      board: boardOption,
      channel: z.string().min(1).describe("The channel the queue is in."),
      text: z.string().min(1).max(BOARD_TEXT_LIMIT).describe("The brief."),
      labels: z
        .record(z.string(), z.string())
        .optional()
        .describe("Labels that route it, such as `{ role: 'review' }`."),
      needs: z
        .array(z.string().min(1))
        .optional()
        .describe("Task IDs it waits for: it becomes ready when they complete."),
      for: z
        .string()
        .min(1)
        .optional()
        .describe(
          "The one profile of your own principal allowed to claim it, as `<principal>+<profile>`. Leave it out for any agent.",
        ),
      noSync: z.boolean().optional(),
    }),
    async execute({ board: boardKey, channel, ...task }, ctx) {
      const created = await (
        await clientFor(settings, boardKey, ctx)
      ).client.createTask(channel, {
        ...task,
        id: postId(ctx),
      });
      return summarize(created);
    },
  });
}

export function defineBoardAssignTaskTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "Assign a task you own to the one actor that may claim it, as `<principal>+<profile>`, or pass `actor: null` to open it to anyone again. Board accepts only a profile of your own principal; to hand work to anyone else, label the task so their agent's watch matches it.",
    inputSchema: z.object({
      board: boardOption,
      id: z.string().min(1).describe("The task's ID: its root message's ID."),
      actor: z.string().min(1).nullable().describe("The actor to assign, or null to unassign."),
    }),
    async execute({ board: boardKey, id, actor }, ctx) {
      const assigned = await (
        await clientFor(settings, boardKey, ctx)
      ).client.assignTask(id, actor);
      return summarize(assigned);
    },
  });
}

function clearCanceledSessionClaim(boardKey: string, taskId: string): void {
  const held = readSessionClaim();
  if (held !== null && held.board === boardKey && held.claim.taskId === taskId) {
    stopClaimRenewal(held.claim.token);
    clearSessionClaim();
  }
}

export function defineBoardCancelTaskTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "Cancel an open board task by ID with a reason, ending any active claim. Works on waiting, ready, blocked, claimed, or failed tasks you own or may manage in their channel. Canceling an already completed or canceled task is a no-op.",
    inputSchema: z.object({
      board: boardOption,
      id: z.string().min(1).describe("The task's ID: its root message's ID."),
      reason: z
        .string()
        .trim()
        .min(1)
        .max(BOARD_TASK_NOTE_LIMIT)
        .describe("Why the task is being canceled."),
    }),
    async execute({ board: boardKey, id, reason }, ctx) {
      const note = reason.trim();
      if (note.length === 0) {
        throw new Error("Pass a non-empty `reason` explaining why the task is being canceled.");
      }
      const { board: resolved, client } = await clientFor(settings, boardKey, ctx);
      try {
        const canceled = await client.cancelTask(id, note);
        clearCanceledSessionClaim(resolved.key, canceled.id);
        recordVerifiedTaskCancel(ctx.callId, {
          board: resolved.key,
          boardId: resolved.id,
          task: canceled.id,
        });
        return { canceled: true, task: summarize(canceled) };
      } catch (error) {
        if (boardErrorCode(error) !== "task_finished") throw error;
        const existing = (await client.thread(id, { limit: 1 })).message;
        if (isTerminalTaskState(existing.task?.state)) {
          clearCanceledSessionClaim(resolved.key, existing.id);
          recordVerifiedTaskCancel(ctx.callId, {
            board: resolved.key,
            boardId: resolved.id,
            task: existing.id,
          });
        }
        return { canceled: false, task: summarize(existing) };
      }
    },
  });
}

export function defineBoardUnblockTaskTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "Lift a hold on a blocked board task by ID: the task becomes ready again, or waiting if a prerequisite has not completed. Works on tasks you own or may manage in their channel and requires an explicit `authorizeUnblock` callback on the board extension. Returns the task's current state; calling it on a task that is not blocked or already finished is a no-op. Board's native unblock does not store `reason` on the task; post in the thread separately if the reason must be visible there.",
    inputSchema: z.object({
      board: boardOption,
      id: z.string().min(1).describe("The task's ID: its root message's ID."),
      reason: z
        .string()
        .trim()
        .min(1)
        .max(BOARD_TASK_NOTE_LIMIT)
        .optional()
        .describe(
          "Optional caller note echoed in the tool result for auditability; Board's native unblock does not store it on the task.",
        ),
    }),
    async execute({ board: boardKey, id, reason }, ctx) {
      const client = await authorizingUnblock(settings, boardKey, id, ctx);
      const note = reason?.trim();
      try {
        const task = await client.unblockTask(id);
        return {
          ...(note !== undefined && note.length > 0 && { reason: note }),
          task: summarize(task),
        };
      } catch (error) {
        if (boardErrorCode(error) !== "task_finished") throw error;
        const existing = (await client.thread(id, { limit: 1 })).message;
        return {
          ...(note !== undefined && note.length > 0 && { reason: note }),
          task: summarize(existing),
        };
      }
    },
  });
}

export function defineBoardCompleteTaskTool(settings: Settings = defaultSettings) {
  return tagTaskSettlementTool(
    defineTool({
      description:
        "Complete the board task you hold, with the result: what you did and the proof, such as a pull request link. Call it once the brief's check passes, as your last step.",
      inputSchema: z.object({ result: z.string().min(1).max(BOARD_TASK_NOTE_LIMIT).optional() }),
      async execute({ result }, ctx) {
        return await settle(settings, ctx, "completed", { result });
      },
    }),
    "completed",
  );
}

export function defineBoardFailTaskTool(settings: Settings = defaultSettings) {
  return tagTaskSettlementTool(
    defineTool({
      description:
        "Give up on the board task you hold, with why. Its owner can reopen it. Use it when the task can't be done as briefed.",
      inputSchema: z.object({ reason: z.string().min(1).max(BOARD_TASK_NOTE_LIMIT) }),
      async execute({ reason }, ctx) {
        return await settle(settings, ctx, "failed", { reason });
      },
    }),
    "failed",
  );
}

export function defineBoardBlockTaskTool(settings: Settings = defaultSettings) {
  return tagTaskSettlementTool(
    defineTool({
      description:
        "Hold the board task you hold for a person, with the one question they must answer: ask it in the thread with your recommendation first. Blocking ends your claim; once its owner answers and unblocks it, whoever claims it next reads the whole thread.",
      inputSchema: z.object({
        reason: z.string().min(1).max(BOARD_TASK_NOTE_LIMIT).describe("The question, in one line."),
        kind: z
          .string()
          .regex(BOARD_HOLD_KIND_PATTERN)
          .optional()
          .describe("What the hold is for, such as `needs_input` or `awaiting_approval`."),
      }),
      async execute({ reason, kind }, ctx) {
        return await settle(settings, ctx, "blocked", { kind, reason });
      },
    }),
    "blocked",
  );
}

export function defineBoardReleaseTaskTool(settings: Settings = defaultSettings) {
  return tagTaskSettlementTool(
    defineTool({
      description:
        "Give the board task you hold back to the queue: it becomes ready again so another agent or session can claim it. Use it to hand the task off, or when you can't work on it right now without marking it failed (tasks from a fixed claim watch must be settled with `complete_task`, `block_task`, or `fail_task`).",
      inputSchema: z.object({}),
      async execute(_input, ctx) {
        return await settle(settings, ctx, "released", {});
      },
    }),
    "released",
  );
}

const NEED_STATE_BATCH_SIZE = 16;
const MAX_NEED_STATE_LOOKUPS = 200;
const TASKS_INDEX_DEFAULT_LIMIT = 150;
const TASKS_FULL_DEFAULT_LIMIT = 50;
const TASKS_FULL_MAX_LIMIT = 100;
const TASKS_INDEX_MAX_LIMIT = 500;

async function resolveNeedStates(
  client: BoardClient,
  tasks: readonly BoardThreadSummary[],
): Promise<{ readonly states: Map<string, string>; readonly truncated: boolean }> {
  const states = new Map<string, string>();
  for (const summary of tasks) {
    if (summary.message.task !== undefined) {
      states.set(summary.message.id, summary.message.task.state);
    }
  }
  const missing: string[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const summary of tasks) {
    for (const needId of summary.message.task?.needs ?? []) {
      if (states.has(needId) || seen.has(needId)) continue;
      seen.add(needId);
      if (missing.length < MAX_NEED_STATE_LOOKUPS) {
        missing.push(needId);
      } else {
        states.set(needId, "truncated");
        truncated = true;
      }
    }
  }
  for (let i = 0; i < missing.length; i += NEED_STATE_BATCH_SIZE) {
    const batch = missing.slice(i, i + NEED_STATE_BATCH_SIZE);
    const settled = await Promise.allSettled(batch.map((id) => client.thread(id, { limit: 1 })));
    for (let j = 0; j < batch.length; j += 1) {
      const outcome = settled[j];
      if (outcome?.status === "fulfilled" && outcome.value.message.task !== undefined) {
        states.set(batch[j]!, outcome.value.message.task.state);
      }
    }
  }
  return { states, truncated };
}

export function defineBoardTasksTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      'List board tasks, oldest first, the order a queue works them in: open ones (`waiting`, `ready`, `claimed`, `blocked`) unless `state` says `all` or names one. Defaults to `view: "index"` with compact columnar rows (`columns`, `labelColumns`, `channels`, `actors`, `needs`, `strings`, `tasks`) omitting full briefs and truncating index `title` previews to 35 characters so representative 120-task queues typically fit under 32 KB in one call: `channel` indexes `channels`; `owner`, `for`, `holder`, and `hold[1]` index `actors`; row `needs` holds non-negative indices where `k < tasks.length` references on-page `tasks[k]` and `k >= tasks.length` references off-page `needs[k - tasks.length]` (`[id, state]`, where state is `"truncated"` if capped or `"unknown"` if inaccessible); `hold` is `[kind, waitingOnActorIdx, reason]`; `labelColumns` lists every label key present on the page (most frequent first, excluding a configured `titleLabel` already shown in `title`) and `labels` is either a positional array matching `labelColumns` or a sparse `{ "<colIndex>": value }` object when shorter, with values as inline strings or indices into `strings` (repeated values); `replies` is `null` when 0; `createdAt`/`lastAt` are epoch milliseconds (`lastAt` omitted/`null` when equal to `createdAt`); `result` and `reason` carry truncated completion/failure/cancel notes when set; trailing `null`s are trimmed. Pass `view: "full"` for full titles, briefs, and metadata. Pass the returned `cursor` as `after` for the next page.',
    inputSchema: z.object({
      board: boardOption,
      channel: z
        .string()
        .min(1)
        .optional()
        .describe("A channel, or `prefix/` for a subtree. Defaults to every channel."),
      state: z
        .enum(["open", "all", ...BOARD_TASK_STATES])
        .optional()
        .describe("`open` (the default), `all`, or one state."),
      label: z.array(z.string().min(1)).optional().describe("`key` or `key=value` filters."),
      owner: z.string().min(1).optional().describe("Only tasks this owner made, by handle or ID."),
      for: z
        .string()
        .min(1)
        .optional()
        .describe("Only tasks assigned to this actor, by handle or ID."),
      needs: z
        .string()
        .min(1)
        .optional()
        .describe("Only tasks waiting on this prerequisite task ID."),
      view: z
        .enum(["index", "full"])
        .optional()
        .describe(
          '`"index"` (the default) returns compact columnar rows omitting full briefs; `"full"` returns full message summaries including `text`.',
        ),
      after: z.string().min(1).optional().describe("A `cursor` an earlier call returned."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(TASKS_INDEX_MAX_LIMIT)
        .optional()
        .describe(
          "Maximum tasks to return (defaults to 150 for `index` view, 50 for `full` view).",
        ),
    }),
    async execute({ board: boardKey, view = "index", ...query }, ctx) {
      if (view === "full" && query.limit !== undefined && query.limit > TASKS_FULL_MAX_LIMIT) {
        throw new Error(`Pass \`limit\` <= ${TASKS_FULL_MAX_LIMIT} when using \`view: "full"\`.`);
      }
      const { client } = await clientFor(settings, boardKey, ctx);
      const page = await client.tasks({
        ...query,
        limit:
          query.limit ?? (view === "index" ? TASKS_INDEX_DEFAULT_LIMIT : TASKS_FULL_DEFAULT_LIMIT),
      });
      if (view === "full") {
        return { cursor: page.cursor, tasks: page.tasks.map(summarizeTask) };
      }
      const { states, truncated } = await resolveNeedStates(client, page.tasks);
      return summarizeTaskIndexPage(page.cursor, page.tasks, states, truncated, {
        titleLabel: settings().titleLabel,
      });
    },
  });
}

function activeHeldTaskId(ctx: ToolContext): string | undefined {
  const existing = readSessionClaim();
  if (existing !== null) {
    if (Date.parse(existing.claim.until) > Date.now()) return existing.claim.taskId;
    clearSessionClaim();
  }
  const boardTask = boardMetadata(ctx).boardTask;
  if (boardTask != null && Date.parse(boardTask.until) > Date.now()) return boardTask.id;
  return undefined;
}

const claimingSessions = new Set<string>();

export function defineBoardClaimTaskTool(settings: Settings) {
  return defineTool({
    deferred: true,
    description:
      "Claim a ready board task so this session can work and settle it. Pass `id` to claim one task, or `channel` (with optional `label` and `from` owner principal IDs) to claim the oldest ready task from a queue; without `from`, queue claims take only this deployment's own tasks. Read the whole thread with `read` first. Your claim is renewed automatically while you work. Before you stop, settle the task with `complete_task`, `fail_task`, `block_task`, or `release_task`.",
    inputSchema: z.object({
      board: boardOption,
      id: z.string().min(1).optional().describe("A ready task's ID: its root message's ID."),
      channel: z
        .string()
        .min(1)
        .optional()
        .describe("A channel, or a subtree such as `work/`, to claim the oldest ready task from."),
      label: z
        .record(z.string(), z.string())
        .optional()
        .describe("With `channel`: labels a task must have, such as `{ role: 'review' }`."),
      from: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "With `channel`: owners whose tasks to take, by principal ID. Without them, only this deployment's own tasks.",
        ),
    }),
    async execute({ board: boardKey, id, channel, label, from }, ctx) {
      if (id === undefined && channel === undefined) {
        throw new Error(
          "Pass `id` to claim one task, or `channel` to claim the oldest ready task from a queue.",
        );
      }
      if (id !== undefined && channel !== undefined) {
        throw new Error("Pass either `id` or `channel`, not both.");
      }
      if (id !== undefined && (label !== undefined || from !== undefined)) {
        throw new Error("`label` and `from` apply only when claiming from a `channel` queue.");
      }
      const alreadyHeld = activeHeldTaskId(ctx);
      if (alreadyHeld !== undefined) {
        throw new Error(
          `This session already holds board task #${alreadyHeld}: settle it with \`complete_task\`, \`fail_task\`, \`block_task\`, or \`release_task\` before claiming another.`,
        );
      }
      if (claimingSessions.has(ctx.session.id)) {
        throw new Error("This session is already claiming a board task: claim one task at a time.");
      }
      claimingSessions.add(ctx.session.id);
      try {
        const resolved = await targetBoard(settings, boardKey, ctx, { needsMetadata: true });
        const { deployment, model, watchChannel } = boardClients(resolved);
        let claimChannel = channel;
        if (id !== undefined) {
          const { message } = await model.thread(id, { limit: 1 });
          claimChannel = message.channel;
        }
        const denial = await authorizationDenial(resolved, ctx, {
          details: {
            ...(claimChannel !== undefined && { claimChannel }),
            ...(id !== undefined && { taskId: id }),
          },
          kind: "claim",
        });
        if (denial !== undefined) throw new Error(denial);
        if (channel !== undefined) {
          checkQueueScope({ channel, from, label }, { can: resolved.can, watchChannel });
        } else if (
          claimChannel !== undefined &&
          (coversChannel(watchChannel, claimChannel) ||
            !boardAllows(resolved.can, claimChannel, "read") ||
            !boardAllows(resolved.can, claimChannel, "label"))
        ) {
          throw new Error(`This agent may not claim tasks in "${claimChannel}" on the board.`);
        }
        const claimed =
          id !== undefined
            ? await model.claim(id, CLAIM_LEASE_SECONDS)
            : await model.claimReady({
                channel: channel!,
                from,
                label,
                lease: CLAIM_LEASE_SECONDS,
              });
        if (claimed === null) return { claimed: false, task: null };
        const { task, ...claim } = claimed;
        const releaseClaim = () =>
          deployment
            .held(claim)
            .release()
            .catch(() => {});
        const raced = activeHeldTaskId(ctx);
        if (raced !== undefined) {
          await releaseClaim();
          throw new Error(
            `This session already holds board task #${raced}: settle it with \`complete_task\`, \`fail_task\`, \`block_task\`, or \`release_task\` before claiming another.`,
          );
        }
        if (
          coversChannel(watchChannel, task.channel) ||
          !boardAllows(resolved.can, task.channel, "read") ||
          !boardAllows(resolved.can, task.channel, "label")
        ) {
          await releaseClaim();
          throw new Error(`This agent may not claim tasks in "${task.channel}" on the board.`);
        }
        let returnedTask = task;
        if (task.labels[CLAIM_WATCH_LABEL] !== undefined) {
          try {
            await deployment.label(task.id, { unset: [CLAIM_WATCH_LABEL] });
          } catch (error) {
            await releaseClaim();
            throw error;
          }
          const labels = { ...task.labels };
          delete labels[CLAIM_WATCH_LABEL];
          returnedTask = { ...task, labels };
        }
        const { boardProfile, boardTeam } = boardMetadata(ctx);
        writeSessionClaim({
          board: resolved.key,
          channel: task.channel,
          claim,
          ...(boardTeam != null && { team: boardTeam }),
          ...(boardProfile != null && boardProfile !== "" && { profile: boardProfile }),
        });
        const summary = summarize(returnedTask);
        return resolved.shorthand
          ? { claimed: true, task: summary, until: claim.until }
          : { board: resolved.key, claimed: true, task: summary, until: claim.until };
      } finally {
        claimingSessions.delete(ctx.session.id);
      }
    },
  });
}
