import { followStreamIterable, type FollowedEvent } from "#client/open-stream.js";
import type { ClientRedirectPolicy, ReconnectOptions } from "#client/types.js";

/** One event read from a session stream, with the cursor to resume from. */
export type FollowedSessionStreamEvent = FollowedEvent;

type FetchHeaders = NonNullable<RequestInit["headers"]>;

/** Headers for each connection attempt: a fixed value, or a function called before each one. */
export type FollowSessionStreamHeaders =
  | FetchHeaders
  | (() => FetchHeaders | Promise<FetchHeaders>);

/** Where and how to read a session stream with `followSessionStream`. */
export interface FollowSessionStreamInput {
  /** Origin and optional path prefix of the server, for example `https://api.example.com`. */
  readonly baseUrl: string;
  /** Route that serves the stream, for example `/api/agents/agent_1/trace`. */
  readonly path: string;
  /** Extra query parameters sent on every connection. `startIndex` is managed by the reader. */
  readonly searchParams?: Readonly<Record<string, string>>;
  /** Request headers, or a function that returns them before each connection attempt. */
  readonly headers?: FollowSessionStreamHeaders;
  /** Stops the read. The iterator then ends without error. */
  readonly signal?: AbortSignal;
  /** First line to read; pass the last `cursor` you saw to resume. Use `0` to read from the start. */
  readonly startIndex: number;
  /** Reconnect policy. `false` reads one connection and ends when it closes. */
  readonly reconnect?: false | ReconnectOptions;
  /** Redirect policy for every request. Defaults to `"error"`. */
  readonly redirect?: ClientRedirectPolicy;
}

/**
 * Follows a session stream served by `sessionStreamResponse` (from `eve/channels/eve`) at any
 * route, and yields typed events with the cursor to resume from.
 *
 * It reconnects when a connection drops or its lease ends, resuming from the last cursor, so no
 * event is repeated or skipped. It ends when the server reports the stream ended or `signal`
 * aborts. Failures are thrown, never retried forever and never an empty stream: a status outside
 * the retryable set (401 and 403 included) throws a `ClientError` at once, retryable statuses and
 * network errors throw after `reconnect.maxAttempts` attempts, and so do `reconnect.maxAttempts`
 * connections in a row that close without delivering an event.
 */
export async function* followSessionStream(
  input: FollowSessionStreamInput,
): AsyncGenerator<FollowedSessionStreamEvent> {
  const { headers } = input;
  yield* followStreamIterable({
    baseUrl: input.baseUrl,
    path: input.path,
    ...(input.searchParams !== undefined && { searchParams: input.searchParams }),
    ...(input.signal !== undefined && { signal: input.signal }),
    ...(input.reconnect !== undefined && { reconnect: input.reconnect }),
    redirect: input.redirect ?? "error",
    startIndex: input.startIndex,
    failAfterMaxAttempts: true,
    resolveHeaders: async () =>
      new Headers(typeof headers === "function" ? await headers() : headers),
  });
}
