import type {
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  BoardWrittenMessage,
} from "../client.ts";
import { authorOf } from "../inbound.ts";

export function written(message: BoardWrittenMessage) {
  return {
    ...summarize(message),
    ...(message.unknownMentions !== undefined && {
      warning: `${message.unknownMentions.map((handle) => `@${handle}`).join(", ")} matched no one on the board, so it stayed plain text and notified no one.`,
    }),
  };
}

export function summarizeThread(thread: BoardThread) {
  return { message: summarize(thread.message), replies: thread.replies.map(summarize) };
}

export function summarize(message: BoardMessage) {
  return {
    attachments: message.attachments.map((attachment) => attachment.name),
    author: authorOf(message),
    channel: message.channel,
    createdAt: message.createdAt,
    id: message.id,
    labels: message.labels,
    re: message.re,
    text: message.deleted ? "(deleted)" : message.text,
    ...(message.task !== undefined && {
      task: {
        blocked: message.task.blocked,
        for: message.task.for,
        holder: message.task.claim?.actor ?? null,
        needs: message.task.needs,
        owner: message.task.owner,
        reason: message.task.reason,
        result: message.task.result,
        state: message.task.state,
        until: message.task.claim?.until ?? null,
      },
    }),
  };
}

export function summarizeTask(summary: BoardThreadSummary) {
  return {
    ...summarize(summary.message),
    replies: summary.replies,
  };
}
