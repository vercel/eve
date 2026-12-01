import {
  type Channel,
  type ChannelContinuationOps,
  type ChannelEvents,
  type ChannelFrom,
  defineChannel,
  POST,
  type TurnPolicy,
} from "eve/channels";
import type { SessionAuthContext } from "eve/context";
import type { Interaction } from "eve/events";
import {
  type ContextAccessor,
  ContextKey,
  createLogger,
  postedIn,
  type PromptQueueState,
  renderTextInteraction,
  type RouteHandler,
  type SignIn,
  signInChallengeText,
  type SignInSurface,
  surfaceEvents,
} from "eve/internal/channels";

import {
  callRecallApi,
  createRecallBot,
  DEFAULT_RECALL_ROUTE,
  getRecallBot,
  leaveRecallCall,
  outputRecallAudio,
  recallBotConfig,
  recallSupportsDirectMessages,
  resolveRecallWebhookUrl,
  sendRecallChatMessage,
  splitRecallChatMessage,
  startRecallOutputMedia,
  stopRecallOutputMedia,
  type RecallApiOptions,
  type RecallSendChatMessageInput,
} from "./api.js";
import {
  parseRecallEvent,
  type RecallChatEvent,
  type RecallMeetingEvent,
  type RecallParticipant,
  resolveRecallVerificationSecret,
  verifyRecallWebhook,
  webhookHeader,
} from "./webhook.js";

const log = createLogger("recall.channel");

const MAX_WEBHOOK_BYTES = 256 * 1024;
const MAX_SENT_CHAT = 10;
const MAX_TRANSCRIPT_LINES = 60;

const RECALL_AUTHENTICATOR = "recall-webhook";

const PostedOutboxKey = new ContextKey<number>("recall.posted-outbox");
const TranscriptKey = new ContextKey<string[]>("recall.transcript");

/** JSON-serializable state for one bot's meeting session. */
export interface RecallChannelState extends PromptQueueState {
  botId: string | null;
  /** Meeting platform, such as `zoom`, from the bot. `null` until it's known. */
  platform: string | null;
  /** The bot's display name, from Recall. Its chat messages echo back under this name. */
  botName?: string;
  /** The bot's recent chat messages, newest last, to drop when they echo back under another name. */
  sentChat?: string[];
  /** @internal The request eve's prompt queue last showed, which a typed reply answers. */
  shownPromptId?: string;
  /** The options of the prompt last shown, so a spoken or loosely typed reply can pick one. */
  shownOptions?: { requestId: string; options: { id: string; label: string }[] };
  /** Set while a bot `receive` sent is still joining; chat waits in `outbox` until it hears the meeting. */
  awaitingCall?: boolean;
  outbox?: { message: string; to?: string }[];
  /** @internal The sign-ins the default flow sent a prompt for, by connection name. */
  pendingSignIns?: Record<string, string>;
}

interface RecallDeliveryState extends RecallChannelState {
  event?: RecallMeetingEvent;
}

/** Input to {@link RecallChannelConfig.shouldRespond}. */
export interface RecallRespondInput {
  readonly event: RecallMeetingEvent;
  /** The line the model will see for this event, such as `Alice: can you file that?`. */
  readonly line: string;
  /** Lines the agent heard but didn't answer since its last turn, oldest first. */
  readonly transcript: readonly string[];
  readonly botName: string;
}

/** Credentials for the Recall API and webhook verification. */
export interface RecallChannelCredentials {
  /** Defaults to `RECALL_API_KEY`. */
  readonly apiKey?: string;
  /** Workspace verification secret (`whsec_…`). Defaults to `RECALL_WORKSPACE_VERIFICATION_SECRET`. */
  readonly verificationSecret?: string;
}

/** Low-level handle on the meeting's bot, exposed to hooks and event handlers. */
export interface RecallHandle {
  readonly botId: string;
  /** Meeting platform, such as `zoom`, from the bot. Unknown in `onMeetingEvent`. */
  readonly platform: string | undefined;
  /** Whether {@link sendChatMessage} can reach one participant. Only Zoom supports it. */
  readonly supportsDirectMessages: boolean;
  /**
   * Posts to the meeting chat, split to fit the platform's limit. Returns
   * `false` instead of throwing when Recall rejects it, such as after the bot
   * left the call. While a bot `receive` sent is still joining, the message
   * waits and posts once the bot hears its first meeting event.
   */
  sendChatMessage(message: string, options?: { readonly to?: string }): Promise<boolean>;
  /** Plays an MP3 clip through the bot. The bot must be created with `automatic_audio_output`. */
  outputAudio(mp3: Uint8Array): Promise<void>;
  /** Streams a web page into the meeting as the bot's camera and microphone (Recall Output Media). */
  startOutputMedia(url: string): Promise<void>;
  stopOutputMedia(): Promise<void>;
  /** Removes the bot from the meeting. */
  leaveCall(): Promise<void>;
  /** Raw Recall REST escape hatch. `path` is relative to `/api/v1`. */
  request<T = unknown>(
    path: string,
    init?: { readonly method?: "GET" | "POST" | "DELETE" | "PATCH"; readonly body?: unknown },
  ): Promise<T>;
}

/** Context passed to {@link RecallChannelConfig.onMeetingEvent}. */
export interface RecallContext {
  readonly recall: RecallHandle;
  /** The configured bot name, for addressing checks. */
  readonly botName: string;
}

/** Channel context for event handlers. */
interface RecallChannelContext {
  readonly recall: RecallHandle;
  state: RecallChannelState;
}

/** Event-handler Recall context, including continuation routing. */
export interface RecallEventContext extends RecallChannelContext, ChannelContinuationOps {}

/**
 * Result of {@link RecallChannelConfig.onMeetingEvent}. Return `null` to drop
 * the event; otherwise supply the session `auth`, and optionally the message
 * the model sees in place of the default speaker-prefixed line.
 */
export type RecallInboundResult = {
  readonly auth: SessionAuthContext | null;
  readonly message?: string;
  readonly title?: string;
} | null;

/** Sync or async {@link RecallInboundResult}. */
export type RecallInboundResultOrPromise =
  | RecallInboundResult
  | undefined
  | Promise<RecallInboundResult | undefined>;

/** Event handlers supported by `recallChannel({ events })`. */
export type RecallChannelEvents = Pick<
  ChannelEvents<RecallChannelContext>,
  | "turn.started"
  | "call.requested"
  | "call.settled"
  | "content.completed"
  | "interaction.opened"
  | "interaction.settled"
  | "turn.settled"
  | "session.ended"
>;

/** Target accepted by `receive(recall, { target })`: sends a new bot to a meeting. */
export interface RecallReceiveTarget {
  readonly meetingUrl: string;
  /** Metadata Recall echoes on every webhook for the bot. */
  readonly metadata?: Readonly<Record<string, string>>;
}

/** Configuration for {@link recallChannel}. */
export interface RecallChannelConfig {
  readonly credentials?: RecallChannelCredentials;
  /** Recall workspace region. Defaults to `RECALL_REGION`, then `us-east-1`. */
  readonly region?: string;
  /** Webhook route for real-time and bot status events. Defaults to `/eve/v1/recall`. */
  readonly route?: string;
  /**
   * The bot's display name. Default speech handling answers utterances that
   * name it, and chat from a participant with this name is the bot's own.
   * Defaults to `eve`.
   */
  readonly botName?: string;
  /**
   * Public URL of the webhook route, for bots `receive` creates. Defaults to
   * `RECALL_WEBHOOK_URL`, then the route on the current Vercel deployment.
   * See `resolveRecallWebhookUrl`.
   */
  readonly webhookUrl?: string;
  /**
   * Policy for messages that arrive while a turn is active. Defaults to
   * `"queue"`: people keep talking while the agent works, and steering would
   * restart it on every utterance.
   */
  readonly turnPolicy?: TurnPolicy;
  readonly api?: Pick<RecallApiOptions, "apiBaseUrl" | "fetch">;
  /**
   * Decides which meeting events reach the session and as whom. Runs in the
   * webhook route, before the session. Defaults to speech, chat, joins, and
   * leaves, each as its participant. See `recallParticipantAuth` and
   * `recallMeetingAuth`. Use `shouldRespond` to decide which of them get an
   * answer.
   */
  onMeetingEvent?(ctx: RecallContext, event: RecallMeetingEvent): RecallInboundResultOrPromise;
  /**
   * Decides whether a line the session heard starts a turn. Lines it declines
   * cost no model call: they're kept and given to the next turn as recent
   * transcript, and they don't withdraw a pending approval or question.
   * Runs inside the session, so it sees the recent transcript; call a fast
   * decision model such as `decide` from `eve/ai` here. Defaults to every chat
   * message and speech that names the bot. A throw falls back to the default.
   */
  shouldRespond?(input: RecallRespondInput): boolean | Promise<boolean>;
  readonly events?: RecallChannelEvents;
}

/** Concrete return type of {@link recallChannel}. */
export interface RecallChannel extends Channel<RecallChannelState, RecallReceiveTarget> {}

/**
 * Recall.ai meeting bot channel: each bot's meeting is one session. Speech and
 * chat arrive through Recall's real-time webhooks, and replies go to the
 * meeting chat.
 */
export function recallChannel(config: RecallChannelConfig = {}): RecallChannel {
  const route = config.route ?? DEFAULT_RECALL_ROUTE;
  const botName = config.botName ?? "eve";
  const onMeetingEvent = config.onMeetingEvent ?? defaultOnMeetingEvent;
  const shouldRespond = async (input: RecallRespondInput): Promise<boolean> => {
    if (config.shouldRespond === undefined) return defaultShouldRespond(input);
    try {
      return await config.shouldRespond(input);
    } catch (error) {
      log.warn("shouldRespond failed; falling back to name matching", { error });
      return defaultShouldRespond(input);
    }
  };
  const api: RecallApiOptions = {
    ...config.api,
    apiKey: config.credentials?.apiKey,
    region: config.region,
  };

  return defineChannel<RecallChannelState, RecallChannelContext, RecallReceiveTarget>({
    turnPolicy: config.turnPolicy ?? "queue",
    state: { botId: null, platform: null },
    audience: () => "unknown",
    metadata: (state) => ({ botId: state.botId, platform: state.platform }),

    context(state) {
      return { recall: buildRecallHandle(api, state), state };
    },

    async deliver(payload, channel) {
      const delivered = payload.state as Partial<RecallDeliveryState> | undefined;
      delete (channel.state as RecallDeliveryState).event;
      const event = delivered?.event;
      if (event === undefined || typeof payload.message !== "string") return;
      if (!channel.state.platform) await identifyBot(api, channel.state);

      const ctx = adapterContextOf(channel);
      if (channel.state.awaitingCall && isInCall(event)) await flushOutbox(channel, ctx);
      if (isOwnChat(event, channel.state)) return {};

      const transcript = ctx.get(TranscriptKey) ?? [];
      const line = payload.message;
      if (!(await shouldRespond({ botName, event, line, transcript }))) {
        ctx.set(TranscriptKey, [...transcript, line].slice(-MAX_TRANSCRIPT_LINES));
        return {};
      }
      const { state: _state, ...delivery } = payload;
      const option =
        "text" in event ? shownOptionIn(channel.state, event.text, botName) : undefined;
      if (option !== undefined) return { ...delivery, answerText: option.id };
      if (transcript.length === 0) return;
      ctx.set(TranscriptKey, []);
      return {
        ...delivery,
        context: [...(payload.context ?? []), formatTranscript(transcript)],
      };
    },

    routes: [
      POST<RecallChannelState>(route, handleWebhook({ api, botName, config, onMeetingEvent })),
    ],

    async receive({ message, target, ...send }, { from }) {
      const bot = await createRecallBot({
        ...api,
        body: recallBotConfig({
          botName,
          meetingUrl: target.meetingUrl,
          metadata: target.metadata,
          webhookUrl: resolveRecallWebhookUrl(config.webhookUrl, route),
        }),
      });
      return await from(bot.id).send(message, {
        ...send,
        state: { awaitingCall: true, botId: bot.id, botName, platform: bot.platform ?? null },
      });
    },

    events: { ...defaultEvents, ...config.events },
  });
}

interface RecallChannelRuntime {
  readonly api: RecallApiOptions;
  readonly botName: string;
  readonly onMeetingEvent: NonNullable<RecallChannelConfig["onMeetingEvent"]>;
}

function handleWebhook(
  input: RecallChannelRuntime & { readonly config: RecallChannelConfig },
): RouteHandler<RecallChannelState> {
  return async (request, { from, waitUntil }) => {
    let secret: string;
    try {
      secret = resolveRecallVerificationSecret(input.config.credentials?.verificationSecret);
    } catch (error) {
      log.error("webhook verification is not configured", { error });
      return new Response("Recall webhook verification is not configured.", { status: 503 });
    }
    const payload = await readBoundedText(request, MAX_WEBHOOK_BYTES);
    if (payload === undefined) return new Response("payload too large", { status: 413 });
    if (!verifyRecallWebhook({ headers: request.headers, payload, secret })) {
      return new Response("unauthorized", { status: 401 });
    }

    let event: RecallMeetingEvent | null;
    try {
      event = parseRecallEvent(JSON.parse(payload));
    } catch {
      log.warn("dropping unparseable Recall webhook");
      return new Response(null, { status: 204 });
    }
    if (event === null || isOwnMessage(event, input.botName)) {
      return new Response(null, { status: 204 });
    }

    waitUntil(
      dispatch({
        ...input,
        deliveryId: webhookHeader(request.headers, "id"),
        event,
        from,
      }),
    );
    return new Response(null, { status: 204 });
  };
}

async function dispatch(
  input: RecallChannelRuntime & {
    readonly deliveryId: string | undefined;
    readonly event: RecallMeetingEvent;
    readonly from: ChannelFrom<RecallDeliveryState>;
  },
): Promise<void> {
  const { event } = input;
  if (event.type === "chat" && event.to === "only_bot") {
    await declinePrivateChat(input.api, event);
    return;
  }
  const ctx: RecallContext = {
    botName: input.botName,
    recall: buildRecallHandle(input.api, { botId: event.botId, platform: null }),
  };

  let result: RecallInboundResult | undefined;
  try {
    result = await input.onMeetingEvent(ctx, event);
  } catch (error) {
    log.error("onMeetingEvent failed", { error });
    return;
  }
  if (result === null || result === undefined) return;

  try {
    await input.from(event.botId).send(result.message ?? formatMeetingEvent(event), {
      answerText: answerTextOf(event, input.botName),
      auth: result.auth,
      idempotencyKey: input.deliveryId,
      context: [formatRecallContextBlock(event)],
      state: { botId: event.botId, event, platform: null },
      title: result.title,
    });
  } catch (error) {
    log.error("Recall delivery failed", { error });
  }
}

/** The line the model sees for one meeting event. */
export function formatMeetingEvent(event: RecallMeetingEvent): string {
  switch (event.type) {
    case "speech":
      return `${event.participant.name}: ${event.text}`;
    case "chat":
      return `${event.participant.name} (in chat):\n${event.text}`;
    case "join":
      return `${event.participant.name} joined the meeting.`;
    case "leave":
      return `${event.participant.name} left the meeting.`;
    case "status":
      return event.status === "call_ended" || event.status === "done"
        ? "The meeting ended. You can no longer post to its chat."
        : `The meeting bot's status changed to ${event.status}.`;
  }
}

function answerTextOf(event: RecallMeetingEvent, botName: string): string | undefined {
  if (event.type === "chat") return event.text;
  if (event.type !== "speech") return undefined;
  let text = event.text;
  if (isAddressedTo(text, botName)) {
    text = text.replace(new RegExp(`^\\W*${escapeRegExp(botName)}\\W*`, "iu"), "");
  }
  return text.replace(/[.!?,;:]+$/u, "").trim();
}

function formatTranscript(lines: readonly string[]): string {
  return [
    "<meeting_transcript>",
    "What was said since your last turn, which you heard but didn't answer:",
    ...lines,
    "</meeting_transcript>",
  ].join("\n");
}

function formatRecallContextBlock(event: RecallMeetingEvent): string {
  const lines = [
    "<recall_context>",
    "channel: meeting",
    `bot_id: ${event.botId}`,
    "response_medium: meeting chat",
    "response_instructions: Your replies are posted to the meeting chat as plain text. Keep them short and skip markdown. Lines are transcribed speech or chat, prefixed with the participant's display name, which is not verified.",
  ];
  if ("participant" in event) {
    const { id, isHost, name } = event.participant;
    lines.push(`participant_id: ${id}`, `participant_name: ${name}`);
    if (isHost) lines.push("participant_is_host: true");
  }
  return [...lines, "</recall_context>"].join("\n");
}

async function identifyBot(api: RecallApiOptions, state: RecallChannelState): Promise<void> {
  if (!state.botId) return;
  try {
    const bot = await getRecallBot({ ...api, botId: state.botId });
    state.platform = bot.platform ?? null;
    if (bot.name !== undefined) state.botName = bot.name;
  } catch (error) {
    log.warn("Recall bot lookup failed; private chat and chat limits fall back", { error });
  }
}

function isInCall(event: RecallMeetingEvent): boolean {
  return event.type !== "status" || event.status.startsWith("in_call");
}

function adapterContextOf(channel: object): ContextAccessor {
  if (!("ctx" in channel)) throw new Error("recallChannel: deliver ran without a step context.");
  return channel.ctx as ContextAccessor;
}

async function flushOutbox(channel: RecallChannelContext, ctx: ContextAccessor): Promise<void> {
  delete channel.state.awaitingCall;
  const outbox = channel.state.outbox ?? [];
  delete channel.state.outbox;
  const posted = ctx.get(PostedOutboxKey) ?? 0;
  for (const { message, to } of outbox.slice(posted)) {
    await channel.recall.sendChatMessage(message, { to: to ?? "everyone" });
  }
  ctx.set(PostedOutboxKey, outbox.length);
}

function shownOptionIn(state: RecallChannelState, text: string, botName: string) {
  const shown = state.shownOptions;
  if (shown === undefined || shown.requestId !== state.shownPromptId) return undefined;
  return matchSpokenOption(text, botName, shown.options);
}

function isOwnMessage(event: RecallMeetingEvent, botName: string): boolean {
  return event.type === "chat" && event.participant.name === botName;
}

function isOwnChat(event: RecallMeetingEvent, state: RecallChannelState): boolean {
  if (event.type !== "chat") return false;
  if (state.botName !== undefined && event.participant.name === state.botName) return true;
  return state.sentChat?.includes(event.text.trim()) === true;
}

function buildRecallHandle(
  api: RecallApiOptions,
  state: Pick<RecallChannelState, "awaitingCall" | "botId" | "outbox" | "platform" | "sentChat">,
): RecallHandle {
  const botId = (): string => {
    if (!state.botId) throw new Error("recallChannel: this session has no Recall bot.");
    return state.botId;
  };
  return {
    get botId() {
      return botId();
    },
    get platform() {
      return state.platform ?? undefined;
    },
    get supportsDirectMessages() {
      return recallSupportsDirectMessages(state.platform ?? undefined);
    },
    async sendChatMessage(message, options) {
      const to = options?.to;
      if (state.awaitingCall) {
        (state.outbox ??= []).push(to === undefined ? { message } : { message, to });
        return true;
      }
      const platform = state.platform ?? undefined;
      state.sentChat = [
        ...(state.sentChat ?? []),
        ...splitRecallChatMessage(message, platform),
      ].slice(-MAX_SENT_CHAT);
      return await postChat(api, {
        botId: botId(),
        message,
        platform,
        to: to === "everyone" ? undefined : to,
      });
    },
    outputAudio: (mp3) => outputRecallAudio({ ...api, botId: botId(), mp3 }),
    startOutputMedia: (url) => startRecallOutputMedia({ ...api, botId: botId(), url }),
    stopOutputMedia: () => stopRecallOutputMedia({ ...api, botId: botId() }),
    leaveCall: () => leaveRecallCall({ ...api, botId: botId() }),
    request: (path, init) => callRecallApi({ ...api, ...init, path }),
  };
}

async function postChat(
  api: RecallApiOptions,
  input: Omit<RecallSendChatMessageInput, keyof RecallApiOptions>,
): Promise<boolean> {
  try {
    await sendRecallChatMessage({ ...api, ...input });
    return true;
  } catch (error) {
    log.error("Recall chat message failed", { error });
    return false;
  }
}

async function declinePrivateChat(api: RecallApiOptions, event: RecallChatEvent): Promise<void> {
  await postChat(api, {
    botId: event.botId,
    message: PRIVATE_CHAT_DECLINED,
    to: event.participant.id,
  });
}

const PRIVATE_CHAT_DECLINED =
  "I can't take private messages in a meeting, because everyone here shares what I remember. Ask me in the meeting chat instead.";

async function readBoundedText(request: Request, maxBytes: number): Promise<string | undefined> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return undefined;
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * One principal per meeting participant, `recall:<botId>:<participantId>`.
 * Participant ids are scoped to one bot, so the principal never carries over
 * to another meeting. The name and email come from the meeting platform and
 * prove nothing.
 */
export function recallParticipantAuth(event: {
  readonly botId: string;
  readonly participant: RecallParticipant;
}): SessionAuthContext {
  const { botId } = event;
  const { id, isHost, name } = event.participant;
  return {
    attributes: { botId, isHost: String(isHost), name, participantId: id },
    authenticator: RECALL_AUTHENTICATOR,
    issuer: "recall",
    principalId: `recall:${botId}:${id}`,
    principalType: "user",
  };
}

/**
 * One service principal for the whole meeting, `recall:<botId>`. Everyone in
 * the meeting acts as it, which lets the `queue` turn policy batch a burst of
 * utterances from different speakers into one turn.
 */
export function recallMeetingAuth(event: { readonly botId: string }): SessionAuthContext {
  return {
    attributes: { botId: event.botId },
    authenticator: RECALL_AUTHENTICATOR,
    issuer: "recall",
    principalId: `recall:${event.botId}`,
    principalType: "service",
  };
}

/**
 * Whether an utterance names the bot as a word, such as "eve, open a ticket"
 * or "thanks eve". Transcription drops case and punctuation, so this matches
 * loosely.
 */
export function isAddressedTo(text: string, botName: string): boolean {
  const name = botName.trim().toLowerCase();
  if (!name) return false;
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(name)}($|[^\\p{L}\\p{N}])`, "iu").test(
    text.toLowerCase(),
  );
}

function defaultOnMeetingEvent(
  _ctx: RecallContext,
  event: RecallMeetingEvent,
): RecallInboundResult {
  return event.type === "status" ? null : { auth: recallParticipantAuth(event) };
}

function defaultShouldRespond(input: RecallRespondInput): boolean {
  const { event } = input;
  if (event.type === "chat") return true;
  return event.type === "speech" && isAddressedTo(event.text, input.botName);
}

const defaultEvents: RecallChannelEvents = {
  ...surfaceEvents<RecallEventContext>({
    post: (channel, text) => channel.recall.sendChatMessage(text),
    restart: "meeting",
    requests: { showOne: showPrompt },
    signIns: recallSignIns,
  }),
  async "content.completed"({ data }, { channel }) {
    if (data.kind !== "text" || typeof data.value !== "string" || !data.value) return;
    await channel.recall.sendChatMessage(data.value);
  },
};

export function recallSignIns(channel: RecallEventContext): SignInSurface {
  const post = async (text: string) => {
    await channel.recall.sendChatMessage(text);
    return undefined;
  };
  return {
    private: false,
    postChallenge: (signIn) => post(signInChallengeText(signIn)),
    async deliverPrivately(signIn) {
      if (!hasCredential(signIn)) return false;
      const participantId = participantIdOf(signIn.principalId, channel.recall.botId);
      if (participantId === undefined || !channel.recall.supportsDirectMessages) return false;
      return channel.recall.sendChatMessage(signInChallengeText(signIn), { to: participantId });
    },
    postStatus(signIn, delivered) {
      if (!hasCredential(signIn)) return post(signInChallengeText(signIn));
      return post(
        delivered
          ? `${signIn.displayName} needs a sign-in. I sent the link privately.`
          : `${signIn.displayName} needs a sign-in, and this meeting's chat can't deliver a private link. Connect ${signIn.displayName} outside the meeting, then ask again.`,
      );
    },
    post,
    posted: postedIn(channel.state, "pendingSignIns"),
  };
}

function hasCredential(signIn: SignIn): boolean {
  return Boolean(signIn.url || signIn.userCode);
}

function participantIdOf(principalId: string | undefined, botId: string): string | undefined {
  const prefix = `recall:${botId}:`;
  return principalId?.startsWith(prefix) ? principalId.slice(prefix.length) : undefined;
}

async function showPrompt(channel: RecallEventContext, interaction: Interaction): Promise<boolean> {
  const { request } = interaction;
  const body = renderTextInteraction(request);
  const instruction =
    (request.options ?? []).length === 0
      ? undefined
      : request.allowFreeform === true
        ? "Reply with a number, or with your own answer."
        : "Reply with a number to choose.";
  const shown = await channel.recall.sendChatMessage(
    instruction === undefined ? body : `${body}\n\n${instruction}`,
  );
  if (shown) {
    channel.state.shownOptions = {
      options: (request.options ?? []).map(({ id, label }) => ({ id, label })),
      requestId: interaction.interactionId,
    };
  }
  return shown;
}

const NUMBER_WORDS = [
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];
const ORDINALS = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
];
const FILLER_WORDS = new Set(
  "okay ok so um uh hey yes yeah yep sure please it that this the option number let's lets go with do pick choose i we and then".split(
    " ",
  ),
);

export function matchSpokenOption<T extends { readonly id: string; readonly label: string }>(
  text: string,
  botName: string,
  options: readonly T[],
): T | undefined {
  const name = words(botName);
  const optionWords = new Set(options.flatMap(({ id, label }) => [...words(id), ...words(label)]));
  const said = words(text);
  const rest: string[] = [];
  for (let i = 0; i < said.length; i++) {
    if (name.length > 0 && name.every((part, j) => said[i + j] === part)) {
      i += name.length - 1;
      continue;
    }
    const word = said[i]!;
    if (word === "one" && ORDINALS.includes(said[i - 1] ?? "")) continue;
    if (optionWords.has(word)) rest.push(word);
    else if (NUMBER_WORDS.includes(word)) rest.push(String(NUMBER_WORDS.indexOf(word) + 1));
    else if (ORDINALS.includes(word)) rest.push(String(ORDINALS.indexOf(word) + 1));
    else if (!FILLER_WORDS.has(word)) rest.push(word);
  }
  const phrase = rest.join(" ");
  if (!phrase) return undefined;
  const named = options.find(
    ({ id, label }) => words(id).join(" ") === phrase || words(label).join(" ") === phrase,
  );
  if (named !== undefined) return named;
  const index = Number(phrase);
  return Number.isInteger(index) && index >= 1 ? options[index - 1] : undefined;
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’]/gu, "'")
    .split(/[^\p{L}\p{N}']+/u)
    .filter(Boolean);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
