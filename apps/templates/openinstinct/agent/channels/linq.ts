import type { LinqAPIV3 } from "@linqapp/sdk";
import { createLinqAdapter } from "@linqapp/chat-sdk-adapter";
import type { AdapterPostableMessage } from "chat";
import type { SessionContext } from "eve/context";
import {
  defaultLinqAuth,
  linqChannel,
  type LinqChannelCredentials,
} from "eve/channels/linq";
import { runtimeAuth } from "@agent/lib/runtime-auth";
import { z } from "zod";
import { resolveLinqReplyTarget } from "@agent/lib/reply-targets";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { getAuth } from "@db/services/auth";
import { sendMessageToolResultSchema } from "@shared/chat/message-delivery";
import { reactToMessageToolResultSchema } from "@shared/chat/reaction";
import { settledToolResult } from "@agent/lib/settled-tool-result";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { normalizeAuthPhoneNumber } from "@shared/identity/phone-number";
import { prepareLinqImageArtifactDelivery } from "../lib/linq-image-artifact/delivery";
import {
  extractImageArtifactMarkdownReferences,
  stripImageArtifactMarkdownReferences,
} from "../lib/linq-image-artifact/markdown";
import { env } from "@shared/environment";
import {
  linqCredentials,
  sendNativeLinqMessage,
} from "@agent/lib/linq/transport";
import {
  finalizeScheduledReportDelivery,
  scheduledReportFromSession,
  scheduledReportSettlementEvents,
} from "@agent/lib/schedules/report-lifecycle";

const verifiedPhoneUserSchema = z.object({
  id: z.string().min(1),
  phoneNumberVerified: z.literal(true),
});
const unavailableReplyTargetSchema = z.object({
  status: z.union([z.literal(400), z.literal(404)]),
});

type LinqMessageContent = Parameters<
  LinqAPIV3["chats"]["messages"]["send"]
>[1]["message"];
type OutgoingMessage = Extract<AdapterPostableMessage, { raw: string }>;

// The Linq adapter only rejects a webhook when the verifier returns `false`,
// while eve's OIDC verifier reports failure as `null`. Translate explicitly so
// an unverified forwarder can never reach message dispatch.
export const linqWebhookVerifier: NonNullable<
  LinqChannelCredentials["webhookVerifier"]
> = async (request) => (await runtimeAuth(request)) ?? false;

const credentials = {
  ...linqCredentials,
  webhookVerifier: env.LINQ_CONNECTOR ? linqWebhookVerifier : () => false,
} satisfies LinqChannelCredentials;

export default linqChannel({
  credentials,
  events: {
    async "interaction.opened"(event, ctx) {
      const { origin, request } = event.data;
      const { thread } = ctx.channel;
      // Approvals and questions render through the default committed handler;
      // delegated sign-ins stay out of the root conversation.
      if (
        request.kind !== "sign-in" ||
        !thread ||
        (origin !== undefined && origin.sessionId !== ctx.session.id)
      )
        return;
      const signIn = request.signIn;
      const displayName = signIn?.displayName ?? signIn?.name ?? "this account";
      if (!thread.isDM) {
        await thread.post({
          raw: `Connect ${displayName} in a direct message with this agent.`,
        });
        return;
      }
      const adapter = ctx.channel.bot.getAdapter("linq");
      const { chatId, pendingHandle } = adapter.decodeThreadId(thread.id);
      if (!chatId || pendingHandle)
        throw new Error(
          "Authorization delivery requires an existing Linq conversation."
        );
      const idempotencyKey = `authorization:${ctx.session.id}:${event.data.interactionId}`;
      await sendNativeLinqMessage(chatId, {
        parts: [
          {
            type: "text",
            value: [
              signIn?.instructions ?? `Connect ${displayName} to continue.`,
              signIn?.userCode ? `Code: ${signIn.userCode}` : undefined,
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
        ],
        idempotency_key: `${idempotencyKey}:prompt`,
      });
      // Linq requires a native link to be the message's only part.
      if (signIn?.url)
        await sendNativeLinqMessage(chatId, {
          parts: [{ type: "link", value: signIn.url }],
          idempotency_key: `${idempotencyKey}:link`,
        });
    },
    async "call.settled"(event, ctx) {
      const { bot, thread } = ctx.channel;
      const result = settledToolResult(event, ctx.view);
      const reaction = reactToMessageToolResultSchema.safeParse(result);
      if (reaction.success) {
        if (!thread) {
          throw new Error(
            "react_to_message requires an active Linq conversation thread."
          );
        }
        // The thread is a persisted snapshot; auth identifies this incoming message.
        const messageId = replyMessageIdInThread(
          resolveLinqReplyTarget({ kind: "current" }, ctx.session.auth),
          thread.id
        );
        if (!messageId) {
          throw new Error("react_to_message requires a current Linq message.");
        }
        const { operation, type } = reaction.data.output;
        const method =
          operation === "remove" ? "removeReaction" : "addReaction";
        await bot.getAdapter("linq")[method](thread.id, messageId, type);
        await finalizeScheduledReportDelivery(ctx);
        return;
      }

      const message = sendMessageToolResultSchema.safeParse(result);
      if (!message.success || message.data.toolName !== "send_message") return;
      if (!thread) {
        throw new Error(
          "send_message requires an active Linq conversation thread."
        );
      }
      const { output } = message.data;
      const report = scheduledReportFromSession(ctx);
      const replyToMessageId = replyMessageIdInThread(
        resolveLinqReplyTarget(output.replyTo, ctx.session.auth),
        thread.id
      );
      const idempotencyKey = report
        ? `scheduled-report:${report.runId}:${String(report.sequence)}`
        : undefined;
      const adapter = bot.getAdapter("linq");

      if (output.kind === "link") {
        const { chatId, pendingHandle } = adapter.decodeThreadId(thread.id);
        if (pendingHandle || !chatId) {
          throw new Error("A Linq reply requires an existing conversation.");
        }
        const link: LinqMessageContent = {
          idempotency_key: idempotencyKey,
          parts: [{ type: "link", value: output.url }],
        };
        await sendWithReplyFallback(
          replyToMessageId,
          (messageId) =>
            sendNativeLinqMessage(chatId, {
              ...link,
              reply_to: { message_id: messageId },
            }),
          () => sendNativeLinqMessage(chatId, link)
        );
        await finalizeScheduledReportDelivery(ctx);
        return;
      }

      const attachments = output.attachments?.map(
        ({ kind, ...attachment }) => ({
          ...attachment,
          type: kind,
        })
      );
      const outgoing: OutgoingMessage = { raw: "" };
      if (output.text) {
        Object.assign(
          outgoing,
          await prepareOutgoingText(output.text, ctx, report?.workerSessionId)
        );
      }
      if (attachments?.length) outgoing.attachments = attachments;
      if (output.text || attachments?.length) {
        await sendWithReplyFallback(
          replyToMessageId,
          (messageId) =>
            replyAdapter.postMessage(thread.id, outgoing, {
              idempotencyKey,
              replyToMessageId: messageId,
            }),
          () =>
            idempotencyKey
              ? adapter.postMessage(thread.id, outgoing, { idempotencyKey })
              : thread.post(outgoing)
        );
      }
      await finalizeScheduledReportDelivery(ctx);
    },
    // Linq output is delivered only through send_message, so the default
    // reply posting is replaced with a no-op.
    // oxlint-disable-next-line eslint/no-empty-function -- Overriding the built-in handler suppresses automatic reply posting.
    async "content.completed"() {},
    ...scheduledReportSettlementEvents,
  },
  async onMessage(context, message) {
    // A shared thread would retain one person's private tool results for others.
    if (message.author.isBot || !context.thread.isDM) return null;

    const auth = defaultLinqAuth(message);
    const authorUserName = z.string().safeParse(message.author.userName);
    const phoneNumber = authorUserName.success
      ? normalizeAuthPhoneNumber(authorUserName.data)
      : undefined;
    const verifiedUserId = phoneNumber
      ? await findVerifiedAuthUserIdByPhoneNumber(phoneNumber)
      : undefined;
    if (!verifiedUserId || !phoneNumber) {
      // Phone possession is the only sign-in factor, so a handle that is not
      // linked to a verified user is unauthenticated: never mint a principal
      // or a workspace for it.
      console.warn("[linq] ignoring message from an unlinked handle", {
        threadId: context.thread.id,
      });
      return null;
    }
    const principalId = `better-auth:${verifiedUserId}`;
    const scope = accessScopeForUser(principalId);
    return {
      auth: {
        ...auth,
        attributes: {
          ...auth.attributes,
          conversationChannel: "linq",
          conversationId: context.thread.id,
          linqThreadId: context.thread.id,
          linqMessageId: message.id,
          phoneNumber,
          workspaceId: scope.workspaceId,
        },
        principalId,
      },
    };
  },
});

const replyAdapter = createLinqAdapter({
  credentials: async () => ({ apiKey: await linqCredentials.apiKey() }),
  webhookVerifier: () => false,
});

function replyMessageIdInThread(
  target: ReturnType<typeof resolveLinqReplyTarget>,
  threadId: string
) {
  return target?.conversationId === threadId ? target.messageId : undefined;
}

async function sendWithReplyFallback(
  replyToMessageId: string | undefined,
  sendReply: (replyToMessageId: string) => Promise<unknown>,
  send: () => Promise<unknown>
) {
  if (!replyToMessageId) {
    await send();
    return;
  }
  try {
    await sendReply(replyToMessageId);
  } catch (error) {
    if (!unavailableReplyTargetSchema.safeParse(error).success) throw error;
    console.warn("[linq] reply target is unavailable", { replyToMessageId });
    await send();
  }
}

async function prepareOutgoingText(
  requestedText: string,
  ctx: SessionContext,
  workerSessionId: string | undefined
): Promise<Pick<OutgoingMessage, "files" | "raw">> {
  const caller = ctx.session.auth.current ?? ctx.session.auth.initiator;
  if (!caller) {
    return {
      raw:
        extractImageArtifactMarkdownReferences(requestedText).length === 0
          ? requestedText
          : [
              stripImageArtifactMarkdownReferences(requestedText),
              "I couldn't attach the image.",
            ]
              .filter(Boolean)
              .join("\n\n"),
    };
  }
  const delivery = await prepareLinqImageArtifactDelivery(requestedText, {
    rootSessionId: workerSessionId ?? ctx.session.id,
    scope: scopeFromPrincipal(caller),
  });
  const failed = delivery.failedArtifactIds.length;
  if (failed > 0) {
    console.warn("[linq] browser image delivery failed", {
      artifactIds: delivery.failedArtifactIds,
      sessionId: ctx.session.id,
    });
  }
  const failureMessage =
    failed === 0
      ? ""
      : failed === 1
        ? "I couldn't attach one image."
        : `I couldn't attach ${String(failed)} images.`;
  return {
    files: delivery.files.length > 0 ? delivery.files : undefined,
    raw: [delivery.text, failureMessage].filter(Boolean).join("\n\n"),
  };
}

async function findVerifiedAuthUserIdByPhoneNumber(phoneNumber: string) {
  const auth = await getAuth();
  const context = await auth.$context;
  const user = await context.adapter.findOne({
    model: "user",
    where: [{ field: "phoneNumber", value: phoneNumber }],
  });
  const parsed = verifiedPhoneUserSchema.safeParse(user);
  return parsed.success ? parsed.data.id : undefined;
}
