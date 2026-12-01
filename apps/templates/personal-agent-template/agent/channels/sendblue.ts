import { call as readCall } from "eve/events";
import type { ChannelFrom, ChannelSendOptions, ChannelSource } from "eve/channels";
import { defineChannel, POST } from "eve/channels";
import type { SendblueMessagePayload } from "chat-adapter-sendblue";
import { agent } from "../../lib/agent.js";
import { buildAppSessionAuth } from "../../lib/slack-auth.js";
import { fetchPhoneLinkForNumber } from "../lib/phone-internal.js";
import {
  contactNumberFromPayload,
  getSendblueAdapter,
  isInboundSendblueMessage,
  isSendblueConfigured,
  isSendblueServiceAllowed,
  profileSettingsUrl,
  resolveSendblueLineNumber,
  threadIdFromPayload,
  verifySendblueWebhook,
} from "../lib/sendblue.js";

const WEBHOOK_ROUTE = "/eve/v1/sendblue/webhook";

const IMESSAGE_CHANNEL_CONTEXT = [
  "Channel: iMessage (Sendblue). There is no browser UI in this thread.",
  "Answer the user's question directly with tools when needed.",
  "Do not call save_memory unless they explicitly ask you to remember or save something.",
] as const;

interface PendingInputRequest {
  requestId: string;
  toolName: string;
}

interface SendblueChannelState {
  threadId: string | null;
  contactNumber: string | null;
  fromNumber: string | null;
  groupId: string | null;
  isGroup: boolean;
  /** The model run whose tool calls this thread already announced. */
  announcedRunId: string | null;
}

interface SendblueChannelContext {
  sendblue: ReturnType<typeof getSendblueAdapter>;
  state: SendblueChannelState;
}

type SendblueSource = ChannelSource<SendblueChannelState>;
type SendblueSendOptions = ChannelSendOptions<SendblueChannelState>;

function firstNonEmptyLine(text: string) {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
}

async function postToThread(threadId: string, ...lines: string[]) {
  try {
    const sendblue = getSendblueAdapter();
    await sendblue.postMessage(threadId, { markdown: lines.join("\n") });
  } catch (error) {
    console.error("[sendblue] outbound delivery failed", error);
  }
}

function threadIdForState(
  sendblue: ReturnType<typeof getSendblueAdapter>,
  state: Pick<SendblueChannelState, "threadId" | "fromNumber" | "contactNumber">,
) {
  if (state.fromNumber && state.contactNumber) {
    return sendblue.encodeThreadId({
      fromNumber: state.fromNumber,
      contactNumber: state.contactNumber,
    });
  }

  return state.threadId;
}

const pendingInputByThread = new Map<string, PendingInputRequest[]>();

interface InflightSend {
  source: SendblueSource;
  auth: SendblueSendOptions["auth"];
}

let inflightSend: InflightSend | null = null;

function parseApprovalReply(text: string): "approve" | "deny" | null {
  const normalized = text.trim().toLowerCase();
  if (/^(yes|y|oui|ok|approve|remember)$/u.test(normalized)) {
    return "approve";
  }
  if (/^(no|n|non|skip|deny)$/u.test(normalized)) {
    return "deny";
  }
  return null;
}

function isSaveMemoryRequest(request: PendingInputRequest) {
  return request.toolName === "save_memory";
}

function answer(requests: readonly PendingInputRequest[], optionId: "approve" | "deny") {
  return requests.map((request) => ({ interactionId: request.requestId, optionId }));
}

async function resolvePendingInput(
  threadId: string,
  text: string,
  source: SendblueSource,
  sendOptions: SendblueSendOptions,
) {
  const pending = pendingInputByThread.get(threadId);
  if (!pending?.length) {
    return false;
  }

  const onlySaveMemory = pending.every(isSaveMemoryRequest);
  const approval = onlySaveMemory ? "deny" : parseApprovalReply(text);

  if (!approval) {
    await postToThread(
      threadId,
      onlySaveMemory
        ? `Skipping memory save — edit your profile at ${profileSettingsUrl()}.`
        : "Reply YES to approve or NO to skip the pending action.",
    );
    return true;
  }

  pendingInputByThread.delete(threadId);

  try {
    inflightSend = { source, auth: sendOptions.auth };
    await source.respond(answer(pending, approval), { auth: sendOptions.auth });
  } finally {
    inflightSend = null;
  }

  if (onlySaveMemory) {
    await postToThread(
      threadId,
      `Memory saves are not available in iMessage. Edit your profile at ${profileSettingsUrl()}.`,
    );
    return false;
  }

  return true;
}

async function dispatchInbound(
  payload: SendblueMessagePayload,
  from: ChannelFrom<SendblueChannelState>,
) {
  const sendblue = getSendblueAdapter();
  const threadId = threadIdFromPayload(payload, sendblue);
  const contactNumber = contactNumberFromPayload(payload);
  const text = payload.content?.trim() ?? "";

  if (!text) {
    return;
  }

  const link = await fetchPhoneLinkForNumber(contactNumber);
  if (!link) {
    await postToThread(
      threadId,
      `Your phone number is not linked to ${agent.name} yet.`,
      "",
      `Add it in ${profileSettingsUrl()} using E.164 format (for example +33612345678), then message again.`,
    );
    return;
  }

  const auth = buildAppSessionAuth(link.appUserId, {
    channel: "sendblue",
    phone_number: contactNumber,
  });
  const fromNumber = resolveSendblueLineNumber(payload);

  const sendOptions = {
    auth,
    state: {
      threadId,
      contactNumber,
      fromNumber,
      groupId: payload.group_id?.length ? payload.group_id : null,
      isGroup: Boolean(payload.group_id?.length),
      announcedRunId: null,
    } satisfies SendblueChannelState,
  } satisfies SendblueSendOptions;

  const source = from(threadId);

  try {
    if (await resolvePendingInput(threadId, text, source, sendOptions)) {
      return;
    }

    inflightSend = { source, auth };
    await source.send(text, {
      ...sendOptions,
      context: [...IMESSAGE_CHANNEL_CONTEXT],
    });
  } catch (error) {
    console.error("[sendblue] agent send failed", error);
  } finally {
    inflightSend = null;
  }
}

async function handleWebhook(
  request: Request,
  from: ChannelFrom<SendblueChannelState>,
  waitUntil: (promise: Promise<unknown>) => void,
) {
  const ack = () => new Response("OK", { status: 200 });

  if (!isSendblueConfigured()) {
    return new Response("Sendblue is not configured", { status: 503 });
  }

  if (!verifySendblueWebhook(request)) {
    return new Response("Unauthorized", { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  if (!body || typeof body !== "object" || "is_typing" in body) {
    return ack();
  }

  if (!isInboundSendblueMessage(body)) {
    return ack();
  }

  const payload = body;

  if (!isSendblueServiceAllowed(payload.service)) {
    return ack();
  }

  if (payload.is_outbound || payload.status !== "RECEIVED") {
    return ack();
  }

  if (payload.group_id?.length) {
    const threadId = threadIdFromPayload(payload, getSendblueAdapter());
    waitUntil(
      postToThread(
        threadId,
        `Group chats are not supported yet. Message ${agent.name} in a direct conversation instead.`,
      ),
    );
    return ack();
  }

  waitUntil(dispatchInbound(payload, from));
  return ack();
}

export default defineChannel<SendblueChannelState, SendblueChannelContext>({
  state: {
    threadId: null,
    contactNumber: null,
    fromNumber: null,
    groupId: null,
    isGroup: false,
    announcedRunId: null,
  },

  metadata(state) {
    return {
      contactNumber: state.contactNumber,
      fromNumber: state.fromNumber,
      isGroup: state.isGroup,
      threadId: state.threadId,
    };
  },

  context(state) {
    return { sendblue: getSendblueAdapter(), state };
  },

  routes: [
    POST(WEBHOOK_ROUTE, (request, { from, waitUntil }) => handleWebhook(request, from, waitUntil)),
  ],

  events: {
    async "turn.started"(_event, { channel }) {
      const threadId = threadIdForState(channel.sendblue, channel.state);
      if (!threadId || channel.state.isGroup) {
        return;
      }

      await channel.sendblue.startTyping(threadId).catch(() => undefined);
    },

    async "content.completed"(event, { channel }) {
      const threadId = threadIdForState(channel.sendblue, channel.state);
      if (!threadId || event.data.kind !== "text" || typeof event.data.value !== "string") {
        return;
      }

      // Narration is what the model said before calling tools; post its first line.
      if (event.data.phase === "narration") {
        const narration = firstNonEmptyLine(event.data.value);
        if (narration) {
          channel.state.announcedRunId = event.data.runId ?? null;
          await postToThread(threadId, narration);
        }
        return;
      }

      if (event.data.value) {
        await postToThread(threadId, event.data.value);
      }
    },

    async "call.requested"(event, { channel }) {
      const threadId = threadIdForState(channel.sendblue, channel.state);
      if (!threadId || channel.state.isGroup) {
        return;
      }

      const runId = "runId" in event.data.owner ? event.data.owner.runId : null;
      if (runId !== null && channel.state.announcedRunId !== runId) {
        channel.state.announcedRunId = runId;
        await postToThread(threadId, "Working on that — I'll reply in a moment.");
        return;
      }

      await channel.sendblue.startTyping(threadId).catch(() => undefined);
    },

    async "interaction.opened"(event, ctx) {
      const { channel } = ctx;
      const threadId = threadIdForState(channel.sendblue, channel.state);
      if (!threadId) {
        return;
      }

      const { request } = event.data;
      if (request.kind === "sign-in") {
        const signIn = request.signIn;
        const name = signIn?.displayName ?? signIn?.name ?? "this integration";
        const lines = signIn?.url
          ? [
              `Sign in to ${name} to continue: ${signIn.url}`,
              ...(signIn.userCode ? [`Code: ${signIn.userCode}`] : []),
            ]
          : [
              `Authorization is required for ${name}.`,
              `Open ${profileSettingsUrl()} to connect integrations, then try again.`,
            ];
        await postToThread(threadId, ...lines);
        return;
      }

      const { subject } = event.data;
      const call = "callId" in subject ? readCall(ctx.view, subject.callId) : undefined;
      const pending: PendingInputRequest = {
        requestId: event.data.interactionId,
        toolName: call?.name ?? "",
      };

      if (isSaveMemoryRequest(pending) && inflightSend) {
        await postToThread(
          threadId,
          `Memory saves need the web profile on iMessage — skipping. Edit at ${profileSettingsUrl()}.`,
        );
        try {
          await inflightSend.source.respond(answer([pending], "deny"), {
            auth: inflightSend.auth,
          });
        } catch (error) {
          console.error("[sendblue] save_memory auto-deny failed", error);
        }
        return;
      }

      pendingInputByThread.set(threadId, [...(pendingInputByThread.get(threadId) ?? []), pending]);

      if (isSaveMemoryRequest(pending)) {
        await postToThread(
          threadId,
          `Memory saves are not available in iMessage. Edit your profile at ${profileSettingsUrl()}.`,
        );
        return;
      }

      await postToThread(threadId, request.prompt, "", "Reply YES to approve or NO to skip.");
    },

    async "turn.settled"(event, { channel }) {
      const threadId = threadIdForState(channel.sendblue, channel.state);
      if (!threadId || event.data.outcome !== "failed") {
        return;
      }

      await postToThread(
        threadId,
        "I hit an error while handling your request.",
        "",
        "Please try again, rephrase, or open the web chat if it keeps failing.",
      );
    },

    async "session.ended"(event, { channel }) {
      const threadId = threadIdForState(channel.sendblue, channel.state);
      if (!threadId || event.data.outcome !== "failed") {
        return;
      }

      await postToThread(
        threadId,
        "This session could not recover from an error.",
        "",
        "Send a new message to start again.",
      );
    },
  },
});
