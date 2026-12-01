import {
  emptyTwilioResponse,
  gatherSpeechTwilioResponse,
  parseTwilioVoiceCall,
  parseTwilioVoiceTranscription,
  sayTwilioResponse,
  type TwilioGatherSpeechResponseOptions,
} from "#compiled/@chat-adapter/twilio/voice.js";
import {
  parseTwilioWebhookBody,
  type TwilioMediaPayload,
} from "#compiled/@chat-adapter/twilio/webhook.js";
import type { ChannelFrom } from "#channel/channel-operations.js";
import type { PromptQueueState } from "#channel/prompt-queue.js";
import type { RouteHandler } from "#channel/routes.js";
import { surfaceEvents } from "#channel/surface.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import { createLogger } from "#internal/logging.js";
import {
  buildContextBlock,
  buildSessionAuth,
  postTextPrompt,
  simpleSignInSurface,
  type StandardChannelEvents,
} from "#public/channels/shared/platform.js";
import {
  callTwilioApi,
  createTwilioFetchFile,
  sendTwilioMessage,
  twilioContinuationToken,
  updateTwilioCall,
  type TwilioApiOptions,
  type TwilioApiResponse,
  type TwilioChannelCredentials,
} from "#public/channels/twilio/api.js";
import { verifyTwilioRequest, type TwilioWebhookUrl } from "#public/channels/twilio/verify.js";
import {
  defineChannel,
  GET,
  POST,
  type Channel,
  type ChannelContinuationOps,
} from "#public/definitions/channel.js";
import { readNonEmptyString } from "#shared/guards.js";
import type { MessageContent } from "#shared/message-content.js";

export type { TwilioChannelCredentials };

/** Options for rendering a Twilio `<Gather input="speech">` TwiML response. */
export type TwilioGatherTwimlOptions = TwilioGatherSpeechResponseOptions;

const log = createLogger("twilio.channel");

const TWILIO_SMS_RESPONSE_INSTRUCTIONS =
  "Reply for SMS in plain text. Keep the response concise and avoid Markdown formatting, " +
  "tables, headings, code fences, and long lists. Ask at most one short follow-up question " +
  "when more information is needed.";

/** Channel-owned representation of one inbound Twilio text or media message. */
export interface TwilioTextMessage {
  readonly from: string;
  readonly to: string | undefined;
  readonly body: string;
  readonly messageSid: string | undefined;
  readonly accountSid: string | undefined;
  /** MMS media metadata parsed from Twilio's `MediaUrl*` webhook fields. */
  readonly media?: readonly TwilioMediaPayload[];
  readonly raw: URLSearchParams;
}

/** Channel-owned representation of one inbound Twilio voice call. */
export interface TwilioVoiceCall {
  readonly from: string;
  readonly to: string | undefined;
  readonly callSid: string | undefined;
  readonly accountSid: string | undefined;
  readonly raw: URLSearchParams;
}

/** Channel-owned representation of one inbound Twilio voice transcription. */
export interface TwilioVoiceTranscription {
  readonly from: string;
  readonly to: string | undefined;
  readonly callSid: string | undefined;
  readonly text: string;
  readonly confidence: number | undefined;
  readonly transcriptionSid: string | undefined;
  readonly raw: URLSearchParams;
}

/** Inbound identity fields for the model-visible `<twilio_context>` block. */
export interface TwilioInboundContext {
  readonly from: string;
  readonly to?: string;
  readonly messageSid?: string;
  readonly callSid?: string;
  readonly channel: "text" | "voice";
}

/** Pre-dispatch Twilio context passed to the inbound text, voice, and voice-transcription hooks. */
export interface TwilioContext {
  readonly twilio: TwilioHandle;
}

/** Channel-owned Twilio context returned by `context()`. */
export interface TwilioChannelContext extends TwilioContext {
  state: TwilioChannelState;
}

/** Event-handler Twilio context, including continuation routing. */
export interface TwilioEventContext extends TwilioChannelContext, ChannelContinuationOps {}

/** JSON-serializable state for the phone-number conversation. */
export interface TwilioChannelState extends PromptQueueState {
  /** Caller / sender phone number. */
  from: string | null;
  /** Twilio number or sender that received the latest session-starting webhook. */
  to: string | null;
  /** Most recent inbound SMS SID when this session was started by text. */
  lastMessageSid?: string | null;
  /** Most recent inbound Call SID when this session was started by voice. */
  lastCallSid?: string | null;
  /** @internal The sign-ins the default flow sent a prompt for, by connection name. */
  pendingSignIns?: Record<string, string>;
}

/** Per-session instrumentation snapshot for Twilio runtime telemetry. Reports the active phone-number pair and the most recent message and call SIDs. */
export interface TwilioInstrumentationMetadata extends Record<string, unknown> {
  readonly from: string | null;
  readonly lastCallSid: string | null;
  readonly lastMessageSid: string | null;
  readonly to: string | null;
}

/** Target accepted by `receive(twilio, { target })` for proactive phone-number sessions. */
export interface TwilioReceiveTarget {
  readonly phoneNumber: string;
  /** Twilio sender included in the phone-pair continuation token. */
  readonly from?: string;
}

/** Result of an inbound Twilio text or transcription hook. Return `null` (or `undefined`) to drop the webhook without dispatching; otherwise supply the session `auth` context. */
export type TwilioInboundResult = {
  auth: SessionAuthContext | null;
  /** Overrides the workflow run title without changing the message sent to the model. */
  title?: string;
  /** How this one message treats a running turn, replacing the channel's `turnPolicy` as a whole. */
  turnPolicy?: TurnPolicy;
} | null;

/** Phone-number allow list for inbound Twilio webhook triggers. `"*"` allows every sender. */
export type TwilioAllowFrom =
  | string
  | readonly string[]
  | (() => string | readonly string[] | Promise<string | readonly string[]>);

/**
 * Result of an inbound Twilio voice hook. Return `null` to reject the call.
 * Any result other than `null` accepts the call and can override the answering TwiML.
 */
export interface TwilioVoiceResult {
  /** Prompt spoken before Twilio starts speech recognition. */
  readonly prompt?: string;
  /** BCP 47 language used for speech recognition and the nested `<Say>` prompt. */
  readonly language?: string;
  /** Twilio `<Say voice>` used for the prompt, e.g. `Polly.Joanna-Neural`. */
  readonly voice?: string;
  /** Twilio `<Gather speechModel>` used for speech recognition. */
  readonly speechModel?: string;
  /** Twilio `<Gather timeout>` in seconds. */
  readonly timeoutSeconds?: number;
  /** Twilio `<Gather speechTimeout>`, such as `"auto"` or a second count string. */
  readonly speechTimeout?: string;
  /** Twilio `<Gather hints>` for expected words or phrases. */
  readonly hints?: string | readonly string[];
  /** Twilio `<Gather profanityFilter>` toggle. */
  readonly profanityFilter?: boolean;
}

/** Event handlers supported by `twilioChannel({ events })`. */
export interface TwilioChannelEvents extends StandardChannelEvents<TwilioEventContext> {}

/** SMS/Messaging defaults for Twilio outbound replies. */
export interface TwilioMessagingConfig {
  /** Sender phone number. Defaults to the inbound `To` number when available. */
  readonly from?: string;
  /** Messaging Service SID. Used instead of `from` when supplied. */
  readonly messagingServiceSid?: string;
  /** Optional Twilio status callback URL for outbound messages. */
  readonly statusCallbackUrl?: string;
}

/** Voice webhook defaults for accepting calls and gathering speech. */
export interface TwilioVoiceConfig {
  /** Prompt spoken when a caller reaches the voice route. */
  readonly prompt?: string;
  /** Twilio `<Say voice>` used for the prompt, e.g. `Polly.Joanna-Neural`. */
  readonly voice?: string;
  /** Spoken acknowledgement after a transcription webhook is accepted. */
  readonly acknowledgement?: string;
  /** BCP 47 language used for speech recognition and the nested `<Say>` prompt. */
  readonly language?: string;
  /** Twilio `<Gather speechModel>` used for speech recognition. */
  readonly speechModel?: string;
  /** Twilio `<Gather timeout>` in seconds. */
  readonly timeoutSeconds?: number;
  /** Twilio `<Gather speechTimeout>`, such as `"auto"` or a second count string. */
  readonly speechTimeout?: string;
  /** Twilio `<Gather hints>` for expected words or phrases. */
  readonly hints?: string | readonly string[];
  /** Twilio `<Gather profanityFilter>` toggle. */
  readonly profanityFilter?: boolean;
}

/** Configuration for {@link twilioChannel}. */
export interface TwilioChannelConfig {
  readonly credentials?: TwilioChannelCredentials;
  /**
   * Base route for Twilio webhooks. Defaults to `/eve/v1/twilio` and
   * mounts `/messages`, `/voice`, and `/voice/transcription` below it.
   */
  readonly route?: string;
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /**
   * Public URL Twilio used for signing. Set this when proxies or local
   * tunnels make `request.url` differ from the configured webhook URL.
   */
  readonly webhookUrl?: TwilioWebhookUrl;
  /** Public base URL used to render absolute voice `<Gather action>` URLs. */
  readonly publicBaseUrl?: string | ((request: Request) => string | Promise<string>);
  /**
   * Exact caller/sender numbers allowed to reach inbound hooks, or `"*"` to
   * allow every verified Twilio sender. Resolvers run on each inbound webhook.
   */
  readonly allowFrom: TwilioAllowFrom;
  readonly messaging?: TwilioMessagingConfig;
  readonly voice?: TwilioVoiceConfig;
  readonly api?: Omit<TwilioApiOptions, "credentials">;
  /** Inbound text hook. Defaults to phone-number auth and dispatch. */
  onText?(
    ctx: TwilioContext,
    message: TwilioTextMessage,
  ): TwilioInboundResult | Promise<TwilioInboundResult>;
  /** Inbound voice hook. Return `null` to reject the call before gathering speech. */
  onVoice?(
    ctx: TwilioContext,
    call: TwilioVoiceCall,
  ): TwilioVoiceResult | null | undefined | Promise<TwilioVoiceResult | null | undefined>;
  /** Inbound voice transcription hook. Defaults to phone-number auth and dispatch. */
  onVoiceTranscription?(
    ctx: TwilioContext,
    transcription: TwilioVoiceTranscription,
  ): TwilioInboundResult | Promise<TwilioInboundResult>;
  readonly events?: TwilioChannelEvents;
}

/** Low-level Twilio handle exposed to hooks and event handlers. */
export interface TwilioHandle {
  /** Caller / sender phone number bound to this conversation. */
  readonly from: string;
  /** Twilio receiver / sender number for replies, when known. */
  readonly to: string | undefined;
  /** Most recent call SID, when the session started from a voice transcription. */
  readonly callSid: string | undefined;
  /** Raw Twilio REST API escape hatch. `path` is appended to the API base URL (default `https://api.twilio.com`). `body` fields are POSTed as form-encoded parameters. */
  request(
    path: string,
    body: Readonly<Record<string, string | number | boolean | undefined | null>>,
  ): Promise<TwilioApiResponse>;
  /** Sends a text message to this conversation's phone number by default. */
  sendMessage(message: string, options?: TwilioSendMessageOptions): Promise<TwilioApiResponse>;
  /** Updates a live call with replacement TwiML. */
  updateCall(callSid: string, twiml: string): Promise<TwilioApiResponse>;
}

/** Per-call overrides for {@link TwilioHandle.sendMessage}. */
export interface TwilioSendMessageOptions {
  /** Recipient phone number. Defaults to the conversation's `from` number. */
  readonly to?: string;
  /** Sender phone number. Defaults to `messaging.from`, falling back to the inbound `To` number. */
  readonly from?: string;
  /** Messaging Service SID. Defaults to `messaging.messagingServiceSid`. */
  readonly messagingServiceSid?: string;
  /** Twilio status callback URL. Defaults to `messaging.statusCallbackUrl`. */
  readonly statusCallbackUrl?: string;
}

/** Concrete return type of {@link twilioChannel}. */
export interface TwilioChannel extends Channel<
  TwilioChannelState,
  TwilioReceiveTarget,
  TwilioInstrumentationMetadata
> {}

const defaultEvents: TwilioChannelEvents = surfaceEvents<TwilioEventContext>({
  post: (channel, text) => channel.twilio.sendMessage(text),
  restart: "message",
  requests: {
    showOne: (channel, request) => postTextPrompt((t) => channel.twilio.sendMessage(t), request),
  },
  signIns: (channel) =>
    simpleSignInSurface(
      (text) => channel.twilio.sendMessage(text),
      channel.state,
      "pendingSignIns",
    ),
});

/** Twilio channel factory for SMS and speech-transcribed inbound calls. */
export function twilioChannel(config: TwilioChannelConfig): TwilioChannel {
  if (config?.allowFrom === undefined) {
    throw new Error('twilioChannel requires allowFrom. Use allowFrom: "*" to allow all numbers.');
  }
  const base = (config.route ?? "/eve/v1/twilio").replace(/\/$/, "");
  const routes = {
    messages: `${base}/messages`,
    transcription: `${base}/voice/transcription`,
    voice: `${base}/voice`,
  };
  const onText =
    config.onText ??
    ((_ctx, msg) => ({
      auth: buildSessionAuth({
        attributes: { channel: "text", from: msg.from, to: msg.to },
        authenticator: "twilio-webhook",
        issuer: "twilio",
        principalId: `twilio:${msg.from}`,
      }),
    }));
  const onVoice = config.onVoice ?? (() => ({}));
  const onVoiceTranscription =
    config.onVoiceTranscription ??
    ((_ctx, t) => ({
      auth: buildSessionAuth({
        attributes: { channel: "voice", from: t.from, to: t.to },
        authenticator: "twilio-webhook",
        issuer: "twilio",
        principalId: `twilio:${t.from}`,
      }),
    }));

  const verify = async (req: Request) => {
    try {
      return await verifyTwilioRequest(req, {
        authToken: config.credentials?.authToken,
        webhookUrl: config.webhookUrl,
      });
    } catch (error) {
      log.warn("twilio inbound verification failed", { error });
      return null;
    }
  };

  const actionUrl = async (request: Request) => {
    const publicBase =
      typeof config.publicBaseUrl === "function"
        ? await config.publicBaseUrl(request)
        : config.publicBaseUrl;
    if (publicBase) {
      return new URL(
        routes.transcription,
        publicBase.endsWith("/") ? publicBase : `${publicBase}/`,
      ).toString();
    }
    const url = new URL(request.url);
    url.pathname = routes.transcription;
    url.search = "";
    return url.toString();
  };

  const messages: RouteHandler<TwilioChannelState> = async (req, { from, waitUntil }) => {
    const verified = await verify(req);
    if (!verified) return new Response("unauthorized", { status: 401 });
    const parsed = parseTwilioWebhookBody(verified.params);
    if (parsed.kind !== "text") return emptyTwilioResponse();
    if (!(await isAllowed(parsed.from, config.allowFrom)))
      return new Response("forbidden", { status: 403 });
    const textMessage: TwilioTextMessage = {
      accountSid: parsed.accountSid,
      body: parsed.body,
      from: parsed.from,
      media: parsed.media,
      messageSid: parsed.messageSid,
      raw: parsed.raw,
      to: parsed.to,
    };
    waitUntil(
      dispatchInbound({
        channel: "text",
        config,
        content: twilioMessageContent(textMessage),
        from,
        fromNumber: textMessage.from,
        hook: (ctx) => onText(ctx, textMessage),
        messageSid: textMessage.messageSid,
        toNumber: textMessage.to,
      }),
    );
    return emptyTwilioResponse();
  };

  const voice: RouteHandler<TwilioChannelState> = async (req) => {
    const verified = await verify(req);
    if (!verified) return new Response("unauthorized", { status: 401 });
    const rawCall = parseTwilioVoiceCall(verified.params);
    if (!rawCall) return sayTwilioResponse("Missing caller information.");
    if (!(await isAllowed(rawCall.from, config.allowFrom)))
      return new Response("forbidden", { status: 403 });
    const call: TwilioVoiceCall = {
      accountSid: rawCall.accountSid,
      callSid: rawCall.callSid,
      from: rawCall.from,
      raw: rawCall.raw,
      to: rawCall.to,
    };
    let voiceResult: TwilioVoiceResult | null | undefined;
    try {
      voiceResult = await onVoice(
        {
          twilio: buildTwilioHandle({
            callSid: call.callSid,
            config,
            from: call.from,
            to: call.to,
          }),
        },
        call,
      );
    } catch (error) {
      log.error("voice handler failed", { error });
      return new Response("forbidden", { status: 403 });
    }
    if (voiceResult === null) return new Response("forbidden", { status: 403 });
    const opts = voiceResult ?? {};
    return gatherSpeechTwilioResponse({
      actionUrl: await actionUrl(req),
      hints: opts.hints ?? config.voice?.hints,
      language: opts.language ?? config.voice?.language,
      profanityFilter: opts.profanityFilter ?? config.voice?.profanityFilter,
      prompt: opts.prompt ?? config.voice?.prompt ?? "Please say your message after the tone.",
      speechModel: opts.speechModel ?? config.voice?.speechModel,
      speechTimeout: opts.speechTimeout ?? config.voice?.speechTimeout ?? "auto",
      timeoutSeconds: opts.timeoutSeconds ?? config.voice?.timeoutSeconds,
      voice: opts.voice ?? config.voice?.voice,
    });
  };

  const transcription: RouteHandler<TwilioChannelState> = async (req, { from, waitUntil }) => {
    const verified = await verify(req);
    if (!verified) return new Response("unauthorized", { status: 401 });
    const parsed = parseTwilioVoiceTranscription(verified.params);
    if (!parsed?.from) {
      return gatherSpeechTwilioResponse({
        actionUrl: await actionUrl(req),
        language: config.voice?.language,
        prompt: config.voice?.prompt ?? "Please say your message after the tone.",
        speechTimeout: config.voice?.speechTimeout ?? "auto",
        timeoutSeconds: config.voice?.timeoutSeconds,
      });
    }
    if (!(await isAllowed(parsed.from, config.allowFrom)))
      return new Response("forbidden", { status: 403 });
    const t: TwilioVoiceTranscription = {
      callSid: parsed.callSid,
      confidence: parsed.confidence,
      from: parsed.from,
      raw: parsed.raw,
      text: parsed.text,
      to: parsed.to,
      transcriptionSid: parsed.transcriptionSid,
    };
    waitUntil(
      dispatchInbound({
        callSid: t.callSid,
        channel: "voice",
        config,
        content: t.text,
        from,
        fromNumber: t.from,
        hook: (ctx) => onVoiceTranscription(ctx, t),
        toNumber: t.to,
      }),
    );
    return sayTwilioResponse(config.voice?.acknowledgement ?? "Thanks. I'll follow up by text.");
  };

  return defineChannel<
    TwilioChannelState,
    TwilioChannelContext,
    TwilioReceiveTarget,
    TwilioInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    state: { from: null, lastCallSid: null, lastMessageSid: null, to: null },
    metadata: (state) => ({
      from: state.from,
      lastCallSid: state.lastCallSid ?? null,
      lastMessageSid: state.lastMessageSid ?? null,
      to: state.to,
    }),
    audience: () => "private",
    fetchFile: createTwilioFetchFile({ ...config.api, credentials: config.credentials }),
    context: (state) => ({
      state,
      twilio: buildTwilioHandle({
        callSid: state.lastCallSid ?? undefined,
        config,
        from: state.from ?? "",
        to: state.to ?? undefined,
      }),
    }),
    routes: [
      GET<TwilioChannelState>(routes.messages, messages),
      POST<TwilioChannelState>(routes.messages, messages),
      GET<TwilioChannelState>(routes.voice, voice),
      POST<TwilioChannelState>(routes.voice, voice),
      GET<TwilioChannelState>(routes.transcription, transcription),
      POST<TwilioChannelState>(routes.transcription, transcription),
    ],
    async receive({ message, target, ...send }, { from }) {
      const phoneNumber = readNonEmptyString(target.phoneNumber);
      if (!phoneNumber) throw new Error("twilioChannel().receive requires target.phoneNumber.");
      const senderNumber = readNonEmptyString(target.from) ?? config.messaging?.from ?? null;
      return from(
        twilioContinuationToken({ from: phoneNumber, to: senderNumber ?? undefined }),
      ).send(message, {
        ...send,
        state: { from: phoneNumber, lastCallSid: null, lastMessageSid: null, to: senderNumber },
      });
    },
    events: { ...defaultEvents, ...config.events },
  });
}

function twilioMessageContent(message: TwilioTextMessage): MessageContent {
  const media = message.media ?? [];
  if (media.length === 0) return message.body;
  const files = media.map((item) => ({
    data: new URL(item.url),
    mediaType: item.contentType ?? "application/octet-stream",
    type: "file" as const,
  }));
  return message.body.trim().length > 0
    ? [{ text: message.body, type: "text" as const }, ...files]
    : files;
}

function buildTwilioHandle(input: {
  readonly callSid: string | undefined;
  readonly config: TwilioChannelConfig;
  readonly from: string;
  readonly to: string | undefined;
}): TwilioHandle {
  const { api, credentials, messaging } = input.config;
  const defaultFrom = messaging?.from ?? input.to;
  return {
    callSid: input.callSid,
    from: input.from,
    to: input.to,
    request: (path, body) =>
      callTwilioApi({ apiBaseUrl: api?.apiBaseUrl, body, credentials, fetch: api?.fetch, path }),
    sendMessage: (message, options) =>
      sendTwilioMessage({
        apiBaseUrl: api?.apiBaseUrl,
        body: message,
        credentials,
        fetch: api?.fetch,
        from: options?.from ?? defaultFrom,
        messagingServiceSid: options?.messagingServiceSid ?? messaging?.messagingServiceSid,
        statusCallbackUrl: options?.statusCallbackUrl ?? messaging?.statusCallbackUrl,
        to: options?.to ?? input.from,
      }),
    updateCall: (callSid, twiml) =>
      updateTwilioCall({
        apiBaseUrl: api?.apiBaseUrl,
        callSid,
        credentials,
        fetch: api?.fetch,
        twiml,
      }),
  };
}

async function dispatchInbound(input: {
  readonly callSid?: string;
  readonly channel: "text" | "voice";
  readonly config: TwilioChannelConfig;
  readonly content: MessageContent;
  readonly from: ChannelFrom<TwilioChannelState>;
  readonly fromNumber: string;
  readonly hook: (ctx: TwilioContext) => TwilioInboundResult | Promise<TwilioInboundResult>;
  readonly messageSid?: string;
  readonly toNumber?: string;
}): Promise<void> {
  const ctx: TwilioContext = {
    twilio: buildTwilioHandle({
      callSid: input.callSid,
      config: input.config,
      from: input.fromNumber,
      to: input.toNumber,
    }),
  };
  let result: TwilioInboundResult;
  try {
    result = await input.hook(ctx);
  } catch (error) {
    log.error(`${input.channel} handler failed`, { error });
    return;
  }
  if (!result) return;
  const contextBlock = buildContextBlock("twilio_context", [
    ["channel", input.channel],
    ["response_medium", "sms"],
    ["response_instructions", TWILIO_SMS_RESPONSE_INSTRUCTIONS],
    ["from", input.fromNumber],
    ["to", input.toNumber],
    ["message_sid", input.messageSid],
    ["call_sid", input.callSid],
  ]);
  try {
    await input
      .from(twilioContinuationToken({ from: input.fromNumber, to: input.toNumber }))
      .send(input.content, {
        auth: result.auth,
        context: [contextBlock],
        state: {
          from: input.fromNumber,
          lastCallSid: input.callSid ?? null,
          lastMessageSid: input.messageSid ?? null,
          to: input.toNumber ?? null,
        },
        title: result.title,
        ...(result.turnPolicy !== undefined && { turnPolicy: result.turnPolicy }),
      });
  } catch (error) {
    log.error(`${input.channel} delivery failed`, { error });
  }
}

async function isAllowed(from: string, allowFrom: TwilioAllowFrom): Promise<boolean> {
  const resolved = typeof allowFrom === "function" ? await allowFrom() : allowFrom;
  if (resolved === "*") return true;
  return typeof resolved === "string" ? resolved === from : resolved.includes(from);
}
