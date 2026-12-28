import type { BlockKitBlock } from "#channels/slack/blocks.js";
import type { SlackSessionStatus } from "#channels/slack/session-status.js";
import type {
  SlackApiResponse,
  SlackFetch,
  SlackTransportOptions,
} from "#channels/slack/transport.js";
import type { SlackChannelCredentials } from "#channels/slack/types.js";

/** JSON-compatible object accepted and returned by simulated Slack Web API calls. */
export type SlackJsonObject = Record<string, unknown>;

/** Seed input describing a simulated Slack user. */
export interface SlackSimulatedUserInput {
  readonly id: string;
  readonly name?: string;
  readonly realName?: string;
  readonly displayName?: string;
  readonly email?: string;
  readonly teamId?: string;
  readonly isBot?: boolean;
  readonly deleted?: boolean;
  readonly isRestricted?: boolean;
  readonly isUltraRestricted?: boolean;
}

/** Stored user record inside a simulated Slack workspace. */
export interface SlackSimulatedUser {
  readonly id: string;
  readonly name: string;
  readonly realName: string;
  readonly displayName: string;
  readonly email: string;
  readonly teamId: string;
  readonly isBot: boolean;
  readonly deleted: boolean;
  readonly isRestricted: boolean;
  readonly isUltraRestricted: boolean;
}

/** Kind of conversation modeled by the simulated Slack workspace. */
export type SlackSimulatedChannelKind = "public" | "private" | "im" | "mpim" | "code";

/** Seed input describing a simulated Slack channel or direct message. */
export interface SlackSimulatedChannelInput {
  readonly id: string;
  readonly name?: string;
  readonly kind?: SlackSimulatedChannelKind;
  readonly isPrivate?: boolean;
  readonly codeChannel?: boolean;
  readonly dmUserId?: string;
  readonly isShared?: boolean;
  readonly isExtShared?: boolean;
  readonly isPendingExtShared?: boolean;
  readonly isArchived?: boolean;
  readonly teamId?: string;
}

/** Stored conversation record inside a simulated Slack workspace. */
export interface SlackSimulatedChannel {
  readonly id: string;
  readonly name: string;
  readonly kind: SlackSimulatedChannelKind;
  readonly isPrivate: boolean;
  readonly codeChannel: boolean;
  readonly dmUserId?: string;
  readonly isShared: boolean;
  readonly isExtShared: boolean;
  readonly isPendingExtShared: boolean;
  readonly isArchived: boolean;
  readonly teamId: string;
}

/** Seed input describing a simulated file attached to an inbound message or stored upload. */
export interface SlackSimulatedFileInput {
  readonly id?: string;
  readonly name: string;
  readonly title?: string;
  readonly mediaType?: string;
  readonly bytes: Uint8Array | string;
  readonly altText?: string;
  readonly channelId?: string;
  readonly threadTs?: string;
}

/** Stored file record inside the simulated Slack workspace. */
export interface SlackSimulatedFile {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly mediaType: string;
  readonly size: number;
  readonly urlPrivate: string;
  readonly altText?: string;
  readonly channelId?: string;
  readonly threadTs?: string;
}

/** Seed input describing a simulated Slack message. */
export interface SlackSimulatedMessageInput {
  readonly channelId: string;
  readonly ts?: string;
  readonly threadTs?: string;
  readonly userId?: string;
  readonly botId?: string;
  readonly username?: string;
  readonly text?: string;
  readonly markdownText?: string;
  readonly blocks?: readonly BlockKitBlock[];
  readonly files?: readonly SlackSimulatedFileInput[];
  readonly ephemeralUserId?: string;
}

/** Reaction attached to a simulated Slack message. */
export interface SlackSimulatedReaction {
  readonly name: string;
  readonly userId: string;
}

/** Stored message record inside a simulated Slack channel or thread. */
export interface SlackSimulatedMessage {
  readonly channelId: string;
  readonly ts: string;
  readonly threadTs?: string;
  readonly userId?: string;
  readonly botId?: string;
  readonly username?: string;
  readonly text: string;
  readonly markdownText?: string;
  readonly blocks?: readonly BlockKitBlock[];
  readonly files?: readonly SlackSimulatedFile[];
  readonly reactions: readonly SlackSimulatedReaction[];
  readonly ephemeralUserId?: string;
}

/** Modal or App Home view recorded from `views.open`, `views.update`, `views.push`, or `views.publish`. */
export interface SlackSimulatedView {
  readonly id: string;
  readonly kind: "modal" | "home";
  readonly userId?: string;
  readonly triggerId?: string;
  readonly view: SlackJsonObject;
}

/** Interactive button or select option extracted from a posted Block Kit message. */
export interface SlackSimulatedAction {
  readonly channelId: string;
  readonly messageTs: string;
  readonly threadTs?: string;
  readonly actionId: string;
  readonly blockId?: string;
  readonly type: "button" | "static_select" | "radio_buttons";
  readonly label: string;
  readonly value?: string;
  readonly payload: SlackJsonObject;
  readonly messageBlocks: readonly BlockKitBlock[];
}

/** Filter accepted by {@link SlackSimulator.findActions}. */
export interface SlackActionFilter {
  readonly actionId?: string;
  readonly label?: string | RegExp;
  readonly value?: string;
}

/** Recorded Slack Web API call observed by the simulator. */
export interface SlackRecordedApiCall {
  readonly index: number;
  readonly receivedAt: string;
  readonly method: string;
  readonly body: SlackJsonObject;
  readonly response: SlackApiResponse;
}

/** Bulk workspace seed payload accepted by {@link SlackSimulator.seed} and `/_control/seed`. */
export interface SlackSimulatorSeed {
  readonly users?: readonly SlackSimulatedUserInput[];
  readonly channels?: readonly SlackSimulatedChannelInput[];
  readonly messages?: readonly SlackSimulatedMessageInput[];
  readonly files?: readonly SlackSimulatedFileInput[];
}

/** Context passed to custom per-method overrides in {@link SlackSimulatorOptions.methods}. */
export interface SlackSimulatorMethodContext {
  readonly method: string;
  readonly body: SlackJsonObject;
  readonly next: () => SlackApiResponse;
}

/** Custom override for a Slack Web API method, returning a Slack JSON envelope or raw HTTP `Response`. */
export type SlackSimulatorMethodHandler = (
  context: SlackSimulatorMethodContext,
) => Promise<SlackApiResponse | Response> | SlackApiResponse | Response;

/** Configuration options for {@link createSlackSimulator}. */
export interface SlackSimulatorOptions {
  readonly teamId?: string;
  readonly appId?: string;
  readonly botUserId?: string;
  readonly botId?: string;
  readonly botName?: string;
  readonly botToken?: string;
  readonly signingSecret?: string;
  readonly origin?: string;
  readonly strict?: boolean;
  readonly now?: () => number;
  readonly users?: readonly SlackSimulatedUserInput[];
  readonly channels?: readonly SlackSimulatedChannelInput[];
  readonly messages?: readonly SlackSimulatedMessageInput[];
  readonly files?: readonly SlackSimulatedFileInput[];
  readonly methods?: Readonly<Record<string, SlackSimulatorMethodHandler>>;
}

/** HTTP headers accepted by signed Slack request builders. */
export type SlackRequestHeaders = Readonly<Record<string, string>>;

/** Options for signing an arbitrary Slack webhook request. */
export interface SlackSignRequestOptions {
  readonly url: string;
  readonly body: string;
  readonly contentType?: string;
  readonly timestampSeconds?: number;
  readonly headers?: SlackRequestHeaders;
}

/** Options for building a signed inbound Slack message, mention, DM, edit, or code-channel webhook request. */
export interface SlackMessageRequestOptions {
  readonly url: string;
  readonly text: string;
  readonly channelId?: string;
  readonly userId?: string;
  readonly ts?: string;
  readonly threadTs?: string;
  readonly dm?: boolean;
  readonly codeChannel?: boolean;
  readonly mention?: boolean;
  readonly editedTs?: string;
  readonly previousText?: string;
  readonly files?: readonly SlackSimulatedFileInput[];
  readonly eventId?: string;
  readonly seed?: boolean;
  readonly headers?: SlackRequestHeaders;
}

/** Options for building a signed `block_actions` interactive webhook request. */
export interface SlackActionRequestOptions {
  readonly url: string;
  readonly action: SlackSimulatedAction;
  readonly userId?: string;
  readonly triggerId?: string;
  readonly responseUrl?: string;
  readonly headers?: SlackRequestHeaders;
}

/** Options for building a signed `view_submission` webhook request. */
export interface SlackViewSubmissionRequestOptions {
  readonly url: string;
  readonly callbackId: string;
  readonly userId?: string;
  readonly viewId?: string;
  readonly privateMetadata?: string;
  readonly stateValues?: Readonly<Record<string, Readonly<Record<string, SlackJsonObject>>>>;
  readonly headers?: SlackRequestHeaders;
}

/** Options for building a signed `view_closed` webhook request. */
export interface SlackViewClosedRequestOptions {
  readonly url: string;
  readonly callbackId: string;
  readonly userId?: string;
  readonly viewId?: string;
  readonly privateMetadata?: string;
  readonly isCleared?: boolean;
  readonly headers?: SlackRequestHeaders;
}

/** Options for building a signed Slack slash command webhook request. */
export interface SlackSlashCommandRequestOptions {
  readonly url: string;
  readonly command: string;
  readonly text?: string;
  readonly channelId?: string;
  readonly channelName?: string;
  readonly userId?: string;
  readonly triggerId?: string;
  readonly responseUrl?: string;
  readonly headers?: SlackRequestHeaders;
}

/** Options for building a signed `agent_session_stopped` Events API webhook request. */
export interface SlackStopRequestOptions {
  readonly url: string;
  readonly channelId: string;
  readonly threadTs?: string;
  readonly userId?: string;
  readonly streamingMessageTs?: readonly string[];
  readonly eventId?: string;
  readonly headers?: SlackRequestHeaders;
}

/** Credentials and transport options ready to spread into `slackChannel(...)`. */
export interface SlackSimulatorChannelOptions {
  readonly api: SlackTransportOptions;
  readonly credentials: SlackChannelCredentials;
}

/** Configuration for starting a hardened loopback HTTP server around a {@link SlackSimulator}. */
export interface SlackSimulatorServerOptions {
  readonly host?: "127.0.0.1" | "localhost";
  readonly port?: number;
  readonly control?: boolean;
  readonly controlToken?: string;
  readonly maxApiBodyBytes?: number;
  readonly maxUploadBytes?: number;
}

/** Running loopback HTTP server backed by a {@link SlackSimulator}. */
export interface SlackSimulatorServer {
  readonly origin: string;
  readonly host: string;
  readonly port: number;
  readonly apiBaseUrl: string;
  readonly fileBaseUrl: string;
  readonly botToken: string;
  readonly signingSecret: string;
  readonly controlToken?: string;
  readonly close: () => Promise<void>;
}

/** Input for {@link createLocalSlackChannelOptions}. */
export interface LocalSlackChannelOptionsInput {
  readonly apiBaseUrl: string;
  readonly fileBaseUrl?: string;
  readonly botToken: string;
  readonly signingSecret: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** In-memory Slack workspace simulator for local CLI verification, tests, and evals. */
export interface SlackSimulator {
  readonly teamId: string;
  readonly appId: string;
  readonly botUserId: string;
  readonly botId: string;
  readonly botToken: string;
  readonly signingSecret: string;
  readonly origin: string;
  readonly apiBaseUrl: string;
  readonly fileBaseUrl: string;
  readonly fetch: SlackFetch;
  readonly api: SlackTransportOptions;
  readonly credentials: SlackChannelCredentials;
  readonly calls: readonly SlackRecordedApiCall[];
  readonly channels: readonly SlackSimulatedChannel[];
  readonly users: readonly SlackSimulatedUser[];
  readonly views: readonly SlackSimulatedView[];
  channelOptions(): SlackSimulatorChannelOptions;
  seed(payload: SlackSimulatorSeed): void;
  upsertUser(user: SlackSimulatedUserInput): SlackSimulatedUser;
  upsertChannel(channel: SlackSimulatedChannelInput): SlackSimulatedChannel;
  seedMessage(message: SlackSimulatedMessageInput): SlackSimulatedMessage;
  seedFile(file: SlackSimulatedFileInput): SlackSimulatedFile;
  callsSince(index: number): SlackRecordedApiCall[];
  messages(channelId: string, threadTs?: string): SlackSimulatedMessage[];
  latestReply(channelId: string, threadTs?: string): string | undefined;
  reactions(channelId: string, ts: string): SlackSimulatedReaction[];
  threadStatus(channelId: string, threadTs: string): string | undefined;
  sessionStatus(channelId: string, threadTs?: string): SlackSessionStatus | undefined;
  files(channelId?: string, threadTs?: string): SlackSimulatedFile[];
  readFile(fileId: string): Uint8Array | undefined;
  findActions(
    channelId: string,
    threadTs?: string,
    filter?: SlackActionFilter,
  ): SlackSimulatedAction[];
  invoke(method: string, body?: SlackJsonObject): Promise<SlackApiResponse>;
  signRequest(options: SlackSignRequestOptions): Request;
  messageRequest(options: SlackMessageRequestOptions): Request;
  actionRequest(options: SlackActionRequestOptions): Request;
  viewSubmissionRequest(options: SlackViewSubmissionRequestOptions): Request;
  viewClosedRequest(options: SlackViewClosedRequestOptions): Request;
  slashCommandRequest(options: SlackSlashCommandRequestOptions): Request;
  stopRequest(options: SlackStopRequestOptions): Request;
  listen(options?: SlackSimulatorServerOptions): Promise<SlackSimulatorServer>;
  reset(): void;
}
