import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { MessageContent, MessageFilePart } from "#shared/message-content.js";
import type { StandardJSONSchemaV1 } from "#compiled/@standard-schema/spec/index.js";

import type { CancelTurnResult } from "#protocol/cancel-turn.js";
import type { ClearStatus, CompactStatus } from "#protocol/session-control.js";
import type { TurnMode } from "#protocol/turn-mode.js";
export type { TurnMode };
import type { Answer } from "#shared/input.js";
import type { JsonObject } from "#shared/json.js";
import type { ToolStub } from "#shared/tool-stubs.js";
export type { HealthResult } from "#client/health-types.js";

export type {
  AgentInfoChannelEntry,
  AgentInfoChannels,
  AgentInfoConnectionEntry,
  AgentInfoDynamicResolverEntry,
  AgentInfoEntry,
  AgentInfoHookEntry,
  AgentInfoInstructions,
  AgentInfoInstructionsEntry,
  AgentInfoMemoryEntry,
  AgentInfoResult,
  AgentInfoRemoteAgentEntry,
  AgentInfoSandboxEntry,
  AgentInfoScheduleEntry,
  AgentInfoSkillEntry,
  AgentInfoSource,
  AgentInfoSubagentEntry,
  AgentInfoToolEntry,
  AgentInfoTools,
} from "./agent-info-types.js";

/**
 * Static credential value or per-request credential resolver.
 */
export type TokenValue = string | (() => string | Promise<string>);

/**
 * Static custom-headers map or per-request resolver.
 *
 * When a function is provided, it is invoked before every HTTP call so
 * callers can return short-lived values (e.g. refreshed bypass tokens)
 * without rebuilding the client.
 */
export type HeadersValue =
  | Readonly<Record<string, string>>
  | (() => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>);

/**
 * Authentication configuration for the client.
 */
export type ClientAuth =
  | { readonly basic: { readonly username: string; readonly password: TokenValue } }
  | { readonly bearer: TokenValue }
  | { readonly vercelOidc: { readonly token: TokenValue } };

export { VERCEL_TRUSTED_OIDC_IDP_TOKEN_HEADER } from "#shared/vercel-oidc-header.js";

/** Redirect modes supported by the configured fetch implementation. */
export type ClientRedirectPolicy = NonNullable<RequestInit["redirect"]>;

/** Fetch credentials mode, used by browsers to decide whether to include cookies. */
export type ClientCredentialsPolicy = NonNullable<RequestInit["credentials"]>;

/**
 * Configuration for creating a new {@link Client}.
 */
export interface ClientOptions {
  /**
   * Base URL of the eve agent server. Query parameters are included on every
   * request; request-specific parameters override parameters with the same name.
   */
  readonly baseUrl: string;

  /**
   * Authentication configuration. The client resolves credentials before each
   * request, so token-refresh callbacks are called on every HTTP call.
   */
  readonly auth?: ClientAuth;

  /**
   * Custom headers sent with every request. Pass a function to resolve
   * the headers fresh for each request (useful for short-lived tokens
   * that need to be refreshed alongside the bearer credential).
   */
  readonly headers?: HeadersValue;

  /** Fetch credentials mode for every request. Defaults to the platform's fetch behavior. */
  readonly credentials?: ClientCredentialsPolicy;

  /**
   * Redirect policy for every request, including streams. Defaults to
   * `"error"` and overrides a per-request `RequestInit.redirect`. Use
   * `"manual"` to stop at redirects. Browsers expose an opaque response;
   * Node.js exposes the redirect status and headers.
   * `"follow"` explicitly permits forwarding custom headers on redirects.
   */
  readonly redirect?: ClientRedirectPolicy;

  /**
   * Custom fetch implementation used for every HTTP request, including streams
   * and session controls. Defaults to `globalThis.fetch`.
   */
  readonly fetch?: typeof fetch;
}

/**
 * Input object for creating a client session. The first message is required.
 */
export interface SendTurnInput<TOutput = unknown> extends SendTurnOptions<TOutput> {
  readonly message: MessageContent;
}

/** Request options for creating a conversation session before its first turn. */
export interface CreateSessionOptions {
  /**
   * Tool stubs stay fixed for this session and its local subagents.
   * The server must authorize their use.
   */
  readonly stubs?: readonly ToolStub[];
  /** Abort signal for cancelling the creation request. */
  readonly signal?: AbortSignal;
  /** Additional headers for this request only. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options shared by message sends and HITL responses on a client session. */
export interface SendTurnOptions<TOutput = unknown> {
  /** Policy for a message sent while the fixed session has an active turn. */
  readonly turnPolicy?: TurnMode;

  /**
   * Ephemeral client/page context for the current turn.
   *
   * Strings are rendered as user-role model context messages. Objects are
   * JSON-serialized into one user-role model context message. Client context
   * rides along with a message or HITL response; it does not dispatch a turn by
   * itself, remains available to every model call in the turn, and is never
   * persisted to durable session history or exposed to later turns.
   */
  readonly clientContext?: string | readonly string[] | JsonObject;

  /**
   * Optional schema the harness must satisfy before this turn terminates.
   *
   * The client lowers Standard Schema implementations (Zod, Valibot,
   * ArkType, etc.) to JSON Schema before sending the request. The server is
   * authoritative for validation; {@link DeliveryResult.data} is typed to this
   * schema's output type and is not revalidated client-side.
   */
  readonly outputSchema?: StandardJSONSchemaV1<unknown, TOutput> | JsonObject;

  /**
   * Reconnection policy for the response event stream. Omit to use the default
   * policy, or pass `false` when the caller owns cursor recovery.
   */
  readonly reconnect?: false | ReconnectOptions;

  /**
   * Abort signal for cancelling the request.
   */
  readonly signal?: AbortSignal;

  /**
   * Additional headers for this request only. These override same-name
   * client-level headers, including headers generated by `ClientOptions.auth`.
   */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options for answering pending HITL input requests on a client session. */
export type RespondTurnOptions<TOutput = unknown> = Omit<SendTurnOptions<TOutput>, "turnPolicy">;

/**
 * One outbound turn accepted by `SessionStore.send` and passed through `prepareSend`: either a
 * `message` with {@link SendTurnOptions}, or `answers` to pending input requests with
 * {@link RespondTurnOptions}. Never both.
 */
export type SendTurnPayload<TOutput = unknown> =
  | (SendTurnOptions<TOutput> & {
      readonly answers?: never;
      readonly message: MessageContent;
    })
  | (RespondTurnOptions<TOutput> & {
      readonly answers: readonly Answer[];
      readonly turnPolicy?: never;
      readonly message?: never;
    });

import type { ReconnectOptions } from "#shared/session.js";
export type { ReconnectOptions, SessionStreamOptions } from "#shared/session.js";

export type CancelSessionResult = CancelTurnResult;

export type ClearResult =
  | {
      readonly sessionId: string;
      readonly status: Extract<ClearStatus, "accepted">;
    }
  | {
      readonly status: Extract<ClearStatus, "no_active_session">;
    };

export type CompactResult =
  | {
      readonly sessionId: string;
      readonly status: Extract<CompactStatus, "accepted">;
    }
  | {
      readonly status: Extract<CompactStatus, "no_active_session">;
    };

export type { Delivery, DeliveryResult } from "#shared/delivery.js";

/**
 * Response from the health endpoint.
 */
/**
 * Serializable cursor for one fixed, ID-addressed client session.
 */
export interface ClientSessionState {
  /**
   * Opaque value the server issues so later sends reach the session faster. Persist it with the
   * rest of the state and pass it back unchanged; eve may change or extend it in any release.
   * A missing, stale, or rejected value only costs a slower lookup.
   */
  readonly inbox?: string;
  readonly sessionId: string;
  readonly streamIndex: number;
}

/**
 * Finite, cursor-consistent prefix of one durable session stream.
 */
export interface SessionSnapshot {
  /** Events from the start of the session through the durable tail observed when the read opened. */
  readonly events: readonly SessionStreamEvent[];

  /** Session cursor advanced exactly past {@link events}. */
  readonly session: ClientSessionState;
}

/** Binary file input accepted by `uploadFile()`. */
export type UploadFileInput = File | Blob | Uint8Array | ArrayBuffer;

/** Per-request options for uploading a file to an active session. */
export interface UploadFileOptions {
  /** Filename associated with the uploaded file. Defaults to `file.name` for a `File`. */
  readonly filename?: string;
  /** MIME media type for the upload. Defaults to `file.type` for a `File` or `Blob`, or `"application/octet-stream"`. */
  readonly mediaType?: string;
  /** Additional headers for this upload request only. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Abort signal for cancelling the upload request. */
  readonly signal?: AbortSignal;
}

/**
 * File uploaded to an active eve session. Extends {@link MessageFilePart} so it can be
 * passed directly in a message array to `send()`.
 */
export interface UploadedFile extends MessageFilePart<string> {
  /** Server-assigned UUID identifying this session upload. */
  readonly id: string;
  /** Verified size of the uploaded file in bytes. */
  readonly size: number;
}
