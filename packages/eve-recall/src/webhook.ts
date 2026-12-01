import { createHmac, timingSafeEqual } from "node:crypto";

const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

/** A meeting participant as Recall reports them. Names and emails come from the meeting platform and are not verified. */
export interface RecallParticipant {
  /** Recall's participant id, unique within one bot's meeting. */
  readonly id: string;
  readonly name: string;
  readonly isHost: boolean;
  readonly email?: string;
}

interface RecallEventBase {
  readonly botId: string;
  /** Metadata set on the bot when it was created. */
  readonly botMetadata: Readonly<Record<string, string>>;
}

/** A final transcript utterance. */
export interface RecallSpeechEvent extends RecallEventBase {
  readonly type: "speech";
  readonly participant: RecallParticipant;
  readonly text: string;
}

/** A meeting chat message. */
export interface RecallChatEvent extends RecallEventBase {
  readonly type: "chat";
  readonly participant: RecallParticipant;
  readonly text: string;
  /** Who the message was sent to, such as `everyone` or `only_bot`. */
  readonly to: string | undefined;
}

/** A participant joined or left the meeting. */
export interface RecallParticipantEvent extends RecallEventBase {
  readonly type: "join" | "leave";
  readonly participant: RecallParticipant;
}

/** A bot status change, such as `call_ended` or `done`, from Recall's workspace status webhooks. */
export interface RecallStatusEvent extends RecallEventBase {
  readonly type: "status";
  /** The status without its `bot.` prefix, such as `in_call_recording`, `call_ended`, `done`, or `fatal`. */
  readonly status: string;
  readonly subCode: string | undefined;
}

/** One inbound Recall webhook, normalized. */
export type RecallMeetingEvent =
  | RecallSpeechEvent
  | RecallChatEvent
  | RecallParticipantEvent
  | RecallStatusEvent;

/** Real-time events the channel understands; pass these to the bot's `realtime_endpoints`. */
export const RECALL_REALTIME_EVENTS = [
  "transcript.data",
  "participant_events.chat_message",
  "participant_events.join",
  "participant_events.leave",
] as const;

/** Parses a Recall real-time or status webhook body. Returns `null` for events the channel ignores. */
export function parseRecallEvent(payload: unknown): RecallMeetingEvent | null {
  if (!isObject(payload) || typeof payload.event !== "string" || !isObject(payload.data)) {
    return null;
  }
  const envelope = payload.data;
  const bot = isObject(envelope.bot) ? envelope.bot : undefined;
  if (typeof bot?.id !== "string" || !isObject(envelope.data)) return null;
  const base: RecallEventBase = { botId: bot.id, botMetadata: readMetadata(bot.metadata) };
  const data = envelope.data;

  if (payload.event.startsWith("bot.")) {
    return {
      ...base,
      status: payload.event.slice("bot.".length),
      subCode: typeof data.sub_code === "string" ? data.sub_code : undefined,
      type: "status",
    };
  }

  const participant = readParticipant(data.participant);
  if (participant === undefined) return null;

  switch (payload.event) {
    case "transcript.data": {
      const text = Array.isArray(data.words)
        ? normalizeText(
            data.words
              .map((word) => (isObject(word) && typeof word.text === "string" ? word.text : ""))
              .join(" "),
          )
        : "";
      return text ? { ...base, participant, text, type: "speech" } : null;
    }
    case "participant_events.chat_message": {
      const message = isObject(data.data) ? data.data : {};
      const text = typeof message.text === "string" ? message.text.trim() : "";
      if (!text) return null;
      const to = typeof message.to === "string" ? message.to : undefined;
      return { ...base, participant, text, to, type: "chat" };
    }
    case "participant_events.join":
      return { ...base, participant, type: "join" };
    case "participant_events.leave":
      return { ...base, participant, type: "leave" };
    default:
      return null;
  }
}

function readParticipant(value: unknown): RecallParticipant | undefined {
  if (!isObject(value)) return undefined;
  const id = typeof value.id === "number" || typeof value.id === "string" ? String(value.id) : "";
  if (!id) return undefined;
  const name = typeof value.name === "string" && value.name.trim() ? value.name.trim() : "";
  return {
    email: typeof value.email === "string" && value.email ? value.email : undefined,
    id,
    isHost: value.is_host === true,
    name: name || "Unknown participant",
  };
}

function readMetadata(value: unknown): Readonly<Record<string, string>> {
  if (!isObject(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function normalizeText(text: string): string {
  return text
    .replace(/\s+([,.!?;:])/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function webhookHeader(headers: Headers, name: string): string | undefined {
  return headers.get(`webhook-${name}`) ?? headers.get(`svix-${name}`) ?? undefined;
}

/** Resolves the Recall workspace verification secret, falling back to `RECALL_WORKSPACE_VERIFICATION_SECRET`. */
export function resolveRecallVerificationSecret(secret?: string): string {
  const resolved = (secret ?? process.env.RECALL_WORKSPACE_VERIFICATION_SECRET)?.trim();
  if (!resolved) {
    throw new Error(
      "recallChannel: RECALL_WORKSPACE_VERIFICATION_SECRET is required to verify Recall webhooks. Copy it from the Recall dashboard (Developers > Webhooks) or pass credentials.verificationSecret.",
    );
  }
  return resolved;
}

/**
 * Verifies the Svix-style signature Recall puts on real-time and bot status
 * webhooks. Recall signs both with the workspace verification secret.
 */
export function verifyRecallWebhook(input: {
  readonly headers: Headers;
  readonly payload: string;
  readonly secret: string;
  readonly now?: number;
}): boolean {
  const { headers } = input;
  const id = webhookHeader(headers, "id");
  const timestamp = webhookHeader(headers, "timestamp");
  const signatures = webhookHeader(headers, "signature");
  if (!id || !timestamp || !signatures) return false;

  const seconds = Number(timestamp);
  const now = (input.now ?? Date.now()) / 1000;
  if (!Number.isInteger(seconds) || Math.abs(now - seconds) > SIGNATURE_TOLERANCE_SECONDS) {
    return false;
  }

  const expected = Buffer.from(signRecallWebhook({ ...input, id, timestamp: seconds }), "base64");
  return signatures.split(" ").some((candidate) => {
    const [version, signature] = candidate.split(",", 2);
    if (version !== "v1" || !signature) return false;
    const received = Buffer.from(signature, "base64");
    return received.length === expected.length && timingSafeEqual(received, expected);
  });
}

/** Computes the base64 `v1` signature Recall sends for one webhook delivery. */
export function signRecallWebhook(input: {
  readonly id: string;
  readonly payload: string;
  readonly secret: string;
  readonly timestamp: number;
}): string {
  const key = Buffer.from(input.secret.replace(/^whsec_/u, ""), "base64");
  return createHmac("sha256", key)
    .update(`${input.id}.${input.timestamp}.${input.payload}`)
    .digest("base64");
}
