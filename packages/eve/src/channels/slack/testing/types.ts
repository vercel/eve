import type { BlockKitBlock } from "#channels/slack/blocks.js";
import type { SlackSessionStatus } from "#channels/slack/session-status.js";
import type { SlackApiResponse, SlackTransportOptions } from "#channels/slack/transport.js";
import type { SlackChannelCredentials } from "#channels/slack/types.js";

/** Seed input describing a simulated Slack user. */
export interface SlackSimulatedUserInput {
  /** Slack user ID (for example `U0ALICE001`). */
  readonly id: string;
  /** Slack username handle. */
  readonly name?: string;
  /** User's full real name. */
  readonly realName?: string;
  /** User's display name. */
  readonly displayName?: string;
  /** Profile email address. */
  readonly email?: string;
  /** Workspace team ID; defaults to the simulator's `teamId`. */
  readonly teamId?: string;
  /** Whether the user is a bot account. */
  readonly isBot?: boolean;
  /** Whether the user is deactivated. */
  readonly deleted?: boolean;
  /** Whether the user is a multi-channel guest. */
  readonly isRestricted?: boolean;
  /** Whether the user is a single-channel guest. */
  readonly isUltraRestricted?: boolean;
}

/** Stored user record inside a simulated Slack workspace. */
export interface SlackSimulatedUser {
  /** Slack user ID. */
  readonly id: string;
  /** Slack username handle. */
  readonly name: string;
  /** User's full real name. */
  readonly realName: string;
  /** User's display name. */
  readonly displayName: string;
  /** Profile email address. */
  readonly email: string;
  /** Workspace team ID. */
  readonly teamId: string;
  /** Whether the user is a bot account. */
  readonly isBot: boolean;
  /** Whether the user is deactivated. */
  readonly deleted: boolean;
  /** Whether the user is a multi-channel guest. */
  readonly isRestricted: boolean;
  /** Whether the user is a single-channel guest. */
  readonly isUltraRestricted: boolean;
}

/** Visibility and conversation type modeled by a simulated Slack channel. */
export type SlackSimulatedChannelKind = "public" | "private" | "im" | "mpim";

/** Seed input describing a simulated Slack channel or direct message. */
export interface SlackSimulatedChannelInput {
  /** Slack channel ID (for example `C0CHAN0001`, `G0PRIV0001`, `D0DM000001`). */
  readonly id: string;
  /** Channel name without leading `#`. */
  readonly name?: string;
  /** Conversation kind; inferred from the ID prefix (`D` -> `im`, `G` -> `private`, otherwise `public`) when omitted. */
  readonly kind?: SlackSimulatedChannelKind;
  /** Whether this channel is a Slack Agent/Code Channel (`properties.record_channel.record_type = "agent_channel"`). */
  readonly codeChannel?: boolean;
  /** User ID for the human participant of a 1:1 direct message (`kind: "im"`). */
  readonly dmUserId?: string;
  /** Whether the channel is shared across workspaces. */
  readonly isShared?: boolean;
  /** Whether the channel is externally shared (Slack Connect). */
  readonly isExtShared?: boolean;
  /** Whether an external share invitation is pending. */
  readonly isPendingExtShared?: boolean;
  /** Whether the channel is archived. */
  readonly isArchived?: boolean;
  /** Owning workspace team ID; defaults to the simulator's `teamId`. */
  readonly teamId?: string;
}

/** Stored conversation record inside a simulated Slack workspace. */
export interface SlackSimulatedChannel {
  /** Slack channel ID. */
  readonly id: string;
  /** Channel name. */
  readonly name: string;
  /** Conversation visibility and type. */
  readonly kind: SlackSimulatedChannelKind;
  /** Whether the conversation is private (`private`, `im`, or `mpim`). */
  readonly isPrivate: boolean;
  /** Whether this conversation is a Slack code channel. */
  readonly codeChannel: boolean;
  /** User ID of the human participant when `kind === "im"`. */
  readonly dmUserId?: string;
  /** Whether the channel is shared. */
  readonly isShared: boolean;
  /** Whether the channel is externally shared. */
  readonly isExtShared: boolean;
  /** Whether external sharing is pending. */
  readonly isPendingExtShared: boolean;
  /** Whether the channel is archived. */
  readonly isArchived: boolean;
  /** Workspace team ID. */
  readonly teamId: string;
}

/** Seed input describing a simulated file attached to an inbound message or stored upload. */
export interface SlackSimulatedFileInput {
  /** Optional explicit Slack file ID. */
  readonly id?: string;
  /** Filename with extension. */
  readonly name: string;
  /** Display title; defaults to `name`. */
  readonly title?: string;
  /**
   * MIME media type. When omitted, inferred from `name`'s file extension when recognized, falling
   * back to `application/octet-stream`.
   */
  readonly mediaType?: string;
  /** Raw bytes or UTF-8 string contents (use `bytesBase64` over JSON control routes). */
  readonly bytes?: Uint8Array | string;
  /** Base64-encoded binary contents for JSON-safe cross-process seeding. */
  readonly bytesBase64?: string;
  /** Optional image alt text. */
  readonly altText?: string;
  /** Owning channel ID if shared in a conversation. */
  readonly channelId?: string;
  /** Thread root timestamp if shared inside a thread. */
  readonly threadTs?: string;
}

/** Stored file record inside the simulated Slack workspace. */
export interface SlackSimulatedFile {
  /** Slack file ID. */
  readonly id: string;
  /** Filename. */
  readonly name: string;
  /** File title. */
  readonly title: string;
  /** MIME media type. */
  readonly mediaType: string;
  /** Byte length of the stored file. */
  readonly size: number;
  /** Download URL matching `fileBaseUrl` for the simulator or active loopback server. */
  readonly urlPrivate: string;
  /** Optional image alt text. */
  readonly altText?: string;
  /** Channel where the file was shared. */
  readonly channelId?: string;
  /** Thread root timestamp if shared inside a thread. */
  readonly threadTs?: string;
}

/** Seed input describing a simulated Slack message. */
export interface SlackSimulatedMessageInput {
  /** Target Slack channel ID. */
  readonly channelId: string;
  /** Explicit Slack message timestamp; generated monotonically when omitted. */
  readonly ts?: string;
  /** Thread root timestamp when seeding a reply. */
  readonly threadTs?: string;
  /** Author Slack user ID. */
  readonly userId?: string;
  /** Author Slack bot ID when simulating a bot message. */
  readonly botId?: string;
  /** Optional display username. */
  readonly username?: string;
  /** Plain/mrkdwn message text. */
  readonly text?: string;
  /** Slack `markdown_text` field when present. */
  readonly markdownText?: string;
  /** Block Kit blocks attached to the message. */
  readonly blocks?: readonly BlockKitBlock[];
  /** Legacy Slack attachments attached to the message (for example bot unfurls and alert cards). */
  readonly attachments?: readonly Record<string, unknown>[];
  /** Files attached to the message. */
  readonly files?: readonly SlackSimulatedFileInput[];
  /** Recipient user ID when the message is ephemeral. */
  readonly ephemeralUserId?: string;
}

/** Reaction attached to a simulated Slack message. */
export interface SlackSimulatedReaction {
  /** Emoji short name without colons. */
  readonly name: string;
  /** User ID that added the reaction. */
  readonly userId: string;
}

/** Stored message record inside a simulated Slack channel or thread. */
export interface SlackSimulatedMessage {
  /** Channel ID containing the message. */
  readonly channelId: string;
  /** Unique Slack message timestamp. */
  readonly ts: string;
  /** Thread root timestamp for thread replies. */
  readonly threadTs?: string;
  /** Author user ID. */
  readonly userId?: string;
  /** Author bot ID. */
  readonly botId?: string;
  /** Optional display username. */
  readonly username?: string;
  /** Normalized message text. */
  readonly text: string;
  /** Original `markdown_text` value when sent via `markdown_text`. */
  readonly markdownText?: string;
  /** Block Kit blocks attached to the message. */
  readonly blocks?: readonly BlockKitBlock[];
  /** Legacy Slack attachments attached to the message (for example bot unfurls and alert cards). */
  readonly attachments?: readonly Record<string, unknown>[];
  /** Files attached to the message. */
  readonly files?: readonly SlackSimulatedFile[];
  /** Reactions currently on the message. */
  readonly reactions: readonly SlackSimulatedReaction[];
  /** Recipient user ID when the message is ephemeral. */
  readonly ephemeralUserId?: string;
}

/** Modal or App Home view recorded from `views.open`, `views.update`, `views.push`, or `views.publish`. */
export interface SlackSimulatedView {
  /** Slack view ID. */
  readonly id: string;
  /** Whether the view is a modal or App Home view. */
  readonly kind: "modal" | "home";
  /** Target user ID for `views.publish`. */
  readonly userId?: string;
  /** Trigger ID for modal opens. */
  readonly triggerId?: string;
  /** Raw Slack view payload. */
  readonly view: Record<string, unknown>;
}

/** Interactive button or select option extracted from a posted Block Kit message. */
export interface SlackSimulatedAction {
  /** Channel ID where the card was posted. */
  readonly channelId: string;
  /** Timestamp of the card message. */
  readonly messageTs: string;
  /** Thread root timestamp when posted in a thread. */
  readonly threadTs?: string;
  /** Whether the card was posted ephemerally. */
  readonly isEphemeral: boolean;
  /** Intended recipient user ID when `isEphemeral` is `true`. */
  readonly ephemeralUserId?: string;
  /** Slack `action_id` of the control. */
  readonly actionId: string;
  /** Enclosing `block_id`, if present. */
  readonly blockId?: string;
  /** Slack Block Kit element type. */
  readonly type: "button" | "static_select" | "radio_buttons";
  /** Visible text label of the button or option. */
  readonly label: string;
  /** Option or button value. */
  readonly value?: string;
  /** Wire-shaped action object submitted inside `block_actions.actions[0]`. */
  readonly payload: Record<string, unknown>;
  /** Full blocks of the message containing this control. */
  readonly messageBlocks: readonly BlockKitBlock[];
}

/** Query accepted by {@link SlackSimulator.findActions}. */
export interface SlackFindActionsOptions {
  /** Channel ID to search. */
  readonly channelId: string;
  /** Restrict search to messages in this thread. */
  readonly threadTs?: string;
  /** Exact `action_id` match. */
  readonly actionId?: string;
  /** Exact string or regular expression matching the button/option label. */
  readonly label?: string | RegExp;
  /** Exact option/button value match. */
  readonly value?: string;
}

/** Recorded Slack Web API or `response_url` call observed by the simulator. */
export interface SlackRecordedApiCall {
  /** Monotonically increasing sequence number across the simulator's lifetime. */
  readonly index: number;
  /** ISO-8601 timestamp when the call was received. */
  readonly receivedAt: string;
  /** Slack Web API method name (or `"response_url"`). */
  readonly method: string;
  /** Normalized request parameters. */
  readonly body: Record<string, unknown>;
  /** Slack response envelope returned to the caller. */
  readonly response: SlackApiResponse;
}

/** Bulk workspace seed payload accepted by {@link SlackSimulator.seed} and `POST /_control/seed`. */
export interface SlackSimulatorSeed {
  /** Users to upsert. */
  readonly users?: readonly SlackSimulatedUserInput[];
  /** Channels to upsert. */
  readonly channels?: readonly SlackSimulatedChannelInput[];
  /** Messages to seed. */
  readonly messages?: readonly SlackSimulatedMessageInput[];
  /** Standalone files to seed. */
  readonly files?: readonly SlackSimulatedFileInput[];
}

/** Context passed to custom per-method overrides in {@link SlackSimulatorOptions.methods}. */
export interface SlackSimulatorMethodContext {
  /** Slack method name being invoked. */
  readonly method: string;
  /** Normalized request body. */
  readonly body: Record<string, unknown>;
  /** Invokes the simulator's built-in handler for this method. */
  readonly next: () => SlackApiResponse;
}

/** Custom override for a Slack Web API method, returning a Slack JSON envelope or raw HTTP `Response`. */
export type SlackSimulatorMethodHandler = (
  context: SlackSimulatorMethodContext,
) => Promise<SlackApiResponse | Response> | SlackApiResponse | Response;

/** Configuration options for {@link createSlackSimulator}. */
export interface SlackSimulatorOptions {
  /** Workspace team ID; defaults to a unique per-instance ID (`T0SIM...`) to avoid cross-test cache leakage. */
  readonly teamId?: string;
  /** Slack app ID; defaults to a unique per-instance ID (`A0SIM...`). */
  readonly appId?: string;
  /** Bot user ID; defaults to `U0EVEBOT01`. */
  readonly botUserId?: string;
  /** Bot ID; defaults to `B0EVEBOT01`. */
  readonly botId?: string;
  /** Bot display handle; defaults to `eve-simulator`. */
  readonly botName?: string;
  /** Bot token; defaults to a random per-instance `xoxb-eve-sim-...` token. */
  readonly botToken?: string;
  /** Signing secret; defaults to a random per-instance hex secret. */
  readonly signingSecret?: string;
  /** Bare origin (`scheme://host[:port]`) for in-process URLs; defaults to `http://slack.sim.invalid`. */
  readonly origin?: string;
  /** Default destination URL used by request builders when `url` is omitted; defaults to `https://agent.example.com/eve/v1/slack`. */
  readonly webhookUrl?: string;
  /** When `true`, unseeded channels and users fail with `channel_not_found`/`user_not_found`. Defaults to `false`. */
  readonly strict?: boolean;
  /** Clock used for minted message `ts`, `event_time`, and `receivedAt` (webhook HMAC timestamps always use the real wall clock unless explicitly passed). */
  readonly now?: () => number;
  /** Initial users to seed. */
  readonly users?: readonly SlackSimulatedUserInput[];
  /** Initial channels to seed. */
  readonly channels?: readonly SlackSimulatedChannelInput[];
  /** Initial messages to seed. */
  readonly messages?: readonly SlackSimulatedMessageInput[];
  /** Initial standalone files to seed. */
  readonly files?: readonly SlackSimulatedFileInput[];
  /** Per-method overrides or fault injectors (for example HTTP 429 rate-limit responses). */
  readonly methods?: Readonly<Record<string, SlackSimulatorMethodHandler>>;
}

/** Options for signing an arbitrary Slack webhook request. */
export interface SlackSignRequestOptions {
  /** Destination webhook URL; defaults to the simulator's `webhookUrl`. */
  readonly url?: string;
  /** Exact raw body string to sign. */
  readonly body: string;
  /** Request `content-type`; defaults to `application/json`. */
  readonly contentType?: string;
  /** Explicit Unix epoch timestamp in seconds; defaults to the real wall clock (`Math.floor(Date.now() / 1000)`). */
  readonly timestampSeconds?: number;
  /** Optional additional HTTP headers. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options for building a signed inbound Slack message, mention, DM, edit, or code-channel webhook request. */
export interface SlackMessageRequestOptions {
  /** Destination Slack webhook URL; defaults to the simulator's `webhookUrl`. */
  readonly url?: string;
  /** Inbound message text. */
  readonly text: string;
  /** Target channel ID; defaults to the simulator's default public, DM, or code channel. */
  readonly channelId?: string;
  /** Sender Slack user ID; defaults to `U0SIMUSER1`. */
  readonly userId?: string;
  /** Author bot ID when simulating a bot message. */
  readonly botId?: string;
  /** Explicit Slack message subtype (for example `bot_message` or `file_share`). */
  readonly subtype?: string;
  /** Explicit Slack message timestamp. */
  readonly ts?: string;
  /** Thread root timestamp (preserved on code-channel threaded replies as well as standard threads). */
  readonly threadTs?: string;
  /** Route to the default DM channel when `channelId` is omitted. */
  readonly dm?: boolean;
  /** Route to a code channel when `channelId` is omitted, or mark the seeded channel as a code channel. */
  readonly codeChannel?: boolean;
  /** Whether to send an `app_mention` event; defaults to `true` for non-DM, non-code-channel non-edits. */
  readonly mention?: boolean;
  /** Existing message timestamp being edited (`subtype: "message_changed"`). */
  readonly editedTs?: string;
  /** Previous message text for edits; inferred from stored message when omitted. */
  readonly previousText?: string;
  /** Inbound Block Kit blocks attached to the message event. */
  readonly blocks?: readonly BlockKitBlock[];
  /** Inbound legacy attachments attached to the message event. */
  readonly attachments?: readonly Record<string, unknown>[];
  /** Inbound files shared with the message (automatically served from `fileBaseUrl`). */
  readonly files?: readonly SlackSimulatedFileInput[];
  /** Optional Slack `action_token` attached to the inbound event (used by Real-Time Search and `preserveAuthAttributes`). */
  readonly actionToken?: string;
  /** Explicit Slack `event_id`. */
  readonly eventId?: string;
  /** Whether to seed the inbound message (and user/channel when not `strict`) into simulator state; defaults to `true`. */
  readonly seed?: boolean;
  /** Optional additional HTTP headers. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options for building a signed `block_actions` interactive webhook request. */
export interface SlackActionRequestOptions {
  /** Destination Slack webhook URL; defaults to the simulator's `webhookUrl`. */
  readonly url?: string;
  /** Interactive control returned by {@link SlackSimulator.findActions}. */
  readonly action: SlackSimulatedAction;
  /** Clicking user ID; defaults to `action.ephemeralUserId` for ephemeral cards or `U0SIMUSER1`. */
  readonly userId?: string;
  /** Optional Slack `trigger_id`. */
  readonly triggerId?: string;
  /** Optional explicit `response_url`; defaults to a capability-bound simulator action URL. */
  readonly responseUrl?: string;
  /** Optional additional HTTP headers. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options for building a signed `view_submission` webhook request. */
export interface SlackViewSubmissionRequestOptions {
  /** Destination Slack webhook URL; defaults to the simulator's `webhookUrl`. */
  readonly url?: string;
  /** Modal `callback_id`. */
  readonly callbackId: string;
  /** Submitting user ID; defaults to `U0SIMUSER1`. */
  readonly userId?: string;
  /** Optional Slack view ID. */
  readonly viewId?: string;
  /** Optional `private_metadata` string. */
  readonly privateMetadata?: string;
  /** Modal `view.state.values` map. */
  readonly stateValues?: Readonly<
    Record<string, Readonly<Record<string, Record<string, unknown>>>>
  >;
  /** Optional additional HTTP headers. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options for building a signed `view_closed` webhook request. */
export interface SlackViewClosedRequestOptions {
  /** Destination Slack webhook URL; defaults to the simulator's `webhookUrl`. */
  readonly url?: string;
  /** Modal `callback_id`. */
  readonly callbackId: string;
  /** User ID that closed the modal; defaults to `U0SIMUSER1`. */
  readonly userId?: string;
  /** Optional Slack view ID. */
  readonly viewId?: string;
  /** Optional `private_metadata` string. */
  readonly privateMetadata?: string;
  /** Whether the modal stack was cleared. */
  readonly isCleared?: boolean;
  /** Optional additional HTTP headers. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options for building a signed Slack slash command webhook request. */
export interface SlackSlashCommandRequestOptions {
  /** Destination Slack webhook URL; defaults to the simulator's `webhookUrl`. */
  readonly url?: string;
  /** Slash command name (for example `/status`). */
  readonly command: string;
  /** Command argument text. */
  readonly text?: string;
  /** Target channel ID. */
  readonly channelId?: string;
  /** Target channel name. */
  readonly channelName?: string;
  /** Invoking user ID. */
  readonly userId?: string;
  /** Optional `trigger_id`. */
  readonly triggerId?: string;
  /** Optional explicit `response_url`. */
  readonly responseUrl?: string;
  /** Optional additional HTTP headers. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options for building a signed Slack shortcut (`shortcut` or `message_action`) webhook request. */
export interface SlackShortcutRequestOptions {
  /** Destination Slack webhook URL; defaults to the simulator's `webhookUrl`. */
  readonly url?: string;
  /** Shortcut `callback_id`. */
  readonly callbackId: string;
  /** Shortcut type; defaults to `"message_action"` when `messageTs` is supplied, else `"shortcut"`. */
  readonly type?: "shortcut" | "message_action";
  /** Invoking user ID. */
  readonly userId?: string;
  /** Target channel ID for `message_action`. */
  readonly channelId?: string;
  /** Target message timestamp for `message_action`. */
  readonly messageTs?: string;
  /** Target message text for `message_action`. */
  readonly messageText?: string;
  /** Optional `trigger_id`. */
  readonly triggerId?: string;
  /** Optional additional HTTP headers. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options for building a signed `agent_session_stopped` Events API webhook request. */
export interface SlackStopRequestOptions {
  /** Destination Slack webhook URL; defaults to the simulator's `webhookUrl`. */
  readonly url?: string;
  /** Target channel ID. */
  readonly channelId: string;
  /** Thread root timestamp when stopping a threaded turn. */
  readonly threadTs?: string;
  /** User ID that pressed Stop. */
  readonly userId?: string;
  /** Active streaming message timestamps reported by Slack. */
  readonly streamingMessageTs?: readonly string[];
  /** Explicit Slack `event_id`. */
  readonly eventId?: string;
  /** Optional additional HTTP headers. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options for building any custom signed Events API webhook request (for `onEvent`). */
export interface SlackCustomEventRequestOptions {
  /** Destination Slack webhook URL; defaults to the simulator's `webhookUrl`. */
  readonly url?: string;
  /** Inner Slack Events API `event` object (must include `type`). */
  readonly event: Record<string, unknown> & { readonly type: string };
  /** Explicit Slack `event_id`. */
  readonly eventId?: string;
  /** Optional additional HTTP headers. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options for {@link SlackSimulator.waitForCall}. */
export interface SlackWaitForCallOptions {
  /** Only inspect calls with `index >= since`; defaults to `0`. */
  readonly since?: number;
  /** Maximum wait duration in milliseconds; defaults to `5_000`. */
  readonly timeoutMs?: number;
  /** Optional abort signal to cancel the wait early. */
  readonly signal?: AbortSignal;
}

/** Credentials and transport options ready to spread into `slackChannel(...)`. */
export interface SlackSimulatorChannelOptions {
  /** Slack API transport overrides (`apiBaseUrl`, `fileBaseUrl`, and optional in-process `fetch`). */
  readonly api: SlackTransportOptions;
  /** Slack bot token and signing secret matching the simulator. */
  readonly credentials: SlackChannelCredentials;
}

/** Configuration for starting a hardened loopback HTTP server around a {@link SlackSimulator}. */
export interface SlackSimulatorServerOptions {
  /** Loopback host to bind; validated at runtime to be `"127.0.0.1"` or `"localhost"`. Defaults to `"127.0.0.1"`. */
  readonly host?: "127.0.0.1" | "localhost";
  /** TCP port to bind; defaults to `0` (ephemeral free port). */
  readonly port?: number;
  /** Enable Bearer-authenticated `/_control/*` routes for cross-process CLIs and evals. Defaults to `false`. */
  readonly control?: boolean;
  /** Explicit control Bearer token (at least 16 characters; requires `control: true`); generated randomly when omitted. */
  readonly controlToken?: string;
  /** Maximum bytes accepted on `/api/*`, `/actions/*`, and `/_control/*` requests; defaults to 1 MiB. */
  readonly maxApiBodyBytes?: number;
  /** Maximum bytes accepted on `/uploads/*` requests; defaults to 25 MiB. */
  readonly maxUploadBytes?: number;
}

/** Running loopback HTTP server backed by a {@link SlackSimulator}. */
export interface SlackSimulatorServer {
  /** Bound loopback origin (`http://127.0.0.1:<port>`). */
  readonly origin: string;
  /** Bound loopback host. */
  readonly host: string;
  /** Bound TCP port. */
  readonly port: number;
  /** Slack Web API base URL (`<origin>/api/`). */
  readonly apiBaseUrl: string;
  /** Slack file download base URL (`<origin>/files/`). */
  readonly fileBaseUrl: string;
  /** Simulator bot token required in `Authorization: Bearer` on `/api/*` and `/files/*`. */
  readonly botToken: string;
  /** Simulator signing secret for webhook HMAC-SHA256 verification. */
  readonly signingSecret: string;
  /** Control Bearer token when `control: true` was enabled. */
  readonly controlToken?: string;
  /** Returns `slackChannel()` options pointing at this live loopback server. */
  channelOptions(): SlackSimulatorChannelOptions;
  /** Builds a signed inbound message request whose file URLs point at this live loopback server. */
  messageRequest(options: SlackMessageRequestOptions): Request;
  /** Builds a signed `block_actions` request whose `response_url` points at this live loopback server. */
  actionRequest(options: SlackActionRequestOptions): Request;
  /** Builds a signed slash command request whose `response_url` points at this live loopback server. */
  slashCommandRequest(options: SlackSlashCommandRequestOptions): Request;
  /** Closes all active connections and shuts down the HTTP server immediately. */
  close(): Promise<void>;
}

/** In-memory Slack workspace simulator for tests, evals, and local CLI verification. */
export interface SlackSimulator {
  /** Workspace team ID. */
  readonly teamId: string;
  /** Slack app ID. */
  readonly appId: string;
  /** Bot user ID. */
  readonly botUserId: string;
  /** Bot ID. */
  readonly botId: string;
  /** Bot token. */
  readonly botToken: string;
  /** Signing secret for inbound webhooks. */
  readonly signingSecret: string;
  /** Bare origin used for in-process URLs. */
  readonly origin: string;
  /** Default destination webhook URL used by request builders when `url` is omitted. */
  readonly webhookUrl: string;
  /** In-process `slackChannel()` transport and credentials ready to spread into `slackChannel(...)`. */
  channelOptions(): SlackSimulatorChannelOptions;
  /** Snapshot of all recorded calls in order. */
  readonly calls: readonly SlackRecordedApiCall[];
  /** Snapshot of all channels in the workspace. */
  readonly channels: readonly SlackSimulatedChannel[];
  /** Snapshot of all users in the workspace. */
  readonly users: readonly SlackSimulatedUser[];
  /** Snapshot of all recorded modals and App Home views. */
  readonly views: readonly SlackSimulatedView[];
  /** Seeds users, channels, files, and messages into the workspace. */
  seed(payload: SlackSimulatorSeed): void;
  /** Inserts or updates a simulated user. */
  upsertUser(user: SlackSimulatedUserInput): SlackSimulatedUser;
  /** Inserts or updates a simulated channel. */
  upsertChannel(channel: SlackSimulatedChannelInput): SlackSimulatedChannel;
  /** Seeds a message into a channel or thread. */
  seedMessage(message: SlackSimulatedMessageInput): SlackSimulatedMessage;
  /** Seeds a downloadable file into the workspace. */
  seedFile(file: SlackSimulatedFileInput): SlackSimulatedFile;
  /** Returns calls whose monotonic `index` is greater than or equal to `since`. */
  callsSince(since: number): SlackRecordedApiCall[];
  /** Waits until a matching call is recorded or `timeoutMs` elapses. */
  waitForCall(
    predicate: (call: SlackRecordedApiCall) => boolean,
    options?: SlackWaitForCallOptions,
  ): Promise<SlackRecordedApiCall>;
  /** Lists messages in a channel, optionally filtered to one thread. */
  messages(channelId: string, threadTs?: string): SlackSimulatedMessage[];
  /** Returns the latest non-plan, non-HITL-prompt bot reply text in a channel or thread. */
  latestReply(channelId: string, threadTs?: string): string | undefined;
  /** Lists reactions currently on a message. */
  reactions(channelId: string, ts: string): SlackSimulatedReaction[];
  /** Returns the active `assistant.threads.setStatus` string for a thread, if any. */
  threadStatus(channelId: string, threadTs: string): string | undefined;
  /** Returns the latest `agents.sessions.setStatus` value for a channel or thread. */
  sessionStatus(channelId: string, threadTs?: string): SlackSessionStatus | undefined;
  /** Lists stored files, optionally filtered by channel and thread. */
  files(channelId?: string, threadTs?: string): SlackSimulatedFile[];
  /** Returns a copy of a stored file's raw bytes. */
  readFile(fileId: string): Uint8Array | undefined;
  /** Extracts clickable buttons and select options from posted Block Kit cards (including `card.actions`). */
  findActions(options: SlackFindActionsOptions): SlackSimulatedAction[];
  /** Directly invokes a Slack Web API method against the simulator without HTTP framing. */
  invoke(method: string, body?: Record<string, unknown>): Promise<SlackApiResponse>;
  /** Signs an arbitrary Slack webhook request with `x-slack-request-timestamp` and `x-slack-signature`. */
  signRequest(options: SlackSignRequestOptions): Request;
  /** Builds a signed inbound Slack message, mention, DM, edit, file-share, or code-channel request. */
  messageRequest(options: SlackMessageRequestOptions): Request;
  /** Builds a signed `block_actions` request for an action discovered via `findActions()`. */
  actionRequest(options: SlackActionRequestOptions): Request;
  /** Builds a signed `view_submission` modal request. */
  viewSubmissionRequest(options: SlackViewSubmissionRequestOptions): Request;
  /** Builds a signed `view_closed` modal request. */
  viewClosedRequest(options: SlackViewClosedRequestOptions): Request;
  /** Builds a signed Slack slash command request. */
  slashCommandRequest(options: SlackSlashCommandRequestOptions): Request;
  /** Builds a signed Slack global or message shortcut request. */
  shortcutRequest(options: SlackShortcutRequestOptions): Request;
  /** Builds a signed `agent_session_stopped` Events API request. */
  stopRequest(options: SlackStopRequestOptions): Request;
  /** Builds a signed custom Events API request for `onEvent` handlers. */
  eventRequest(options: SlackCustomEventRequestOptions): Request;
  /** Resets workspace state back to the initial seed while preserving monotonic call indices, timestamps, and IDs. */
  reset(): void;
}
