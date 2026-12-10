import {
  createChannelHandler,
  type ChannelHandlerInput,
  type ChannelHandlerOptions,
} from "#hosts/runtime/channel-route.js";
import { createFetchHandler, type FetchHandlerOptions } from "#hosts/runtime/fetch-handler.js";
import { createQueueHandler } from "#hosts/runtime/queue-handler.js";
import {
  createUIMessageHandler,
  toUIMessages,
  toUIMessageStreamResponse,
  type EveUIMessage,
  type EveUIMessageMetadata,
  type EveUIMessagePart,
  type EveUIMessageUsage,
  type UIMessageHandlerOptions,
  type UIMessagesSource,
} from "#hosts/runtime/ui-message-stream.js";
import type { EveRuntime } from "#hosts/runtime/types.js";

export { toUIMessages, toUIMessageStreamResponse };
export type {
  ChannelHandlerInput as ChannelRouteInput,
  ChannelHandlerOptions as ChannelRouteOptions,
  EveUIMessage,
  EveUIMessageMetadata,
  EveUIMessagePart,
  EveUIMessageUsage,
  UIMessagesSource,
};

type NextAfter = (callback: (() => void | Promise<void>) | Promise<unknown>) => void;

let cachedAfter: Promise<NextAfter | undefined> | undefined;

function loadNextAfter(): Promise<NextAfter | undefined> {
  cachedAfter ??= import("next/server.js")
    .then((mod) => (typeof mod.after === "function" ? (mod.after as NextAfter) : undefined))
    .catch(() => undefined);
  return cachedAfter;
}

async function resolveNextWaitUntil(): Promise<((promise: Promise<unknown>) => void) | undefined> {
  const nextAfter = await loadNextAfter();
  if (nextAfter === undefined) return undefined;
  return (promise: Promise<unknown>) => {
    try {
      nextAfter(promise);
    } catch {
      promise.catch(() => undefined);
    }
  };
}

/** Next.js App Router verb map returned by {@link createRouteHandler}. */
export interface NextRouteHandlers {
  /** Handles `GET` health checks, SSE event streams, blob downloads, and OAuth callbacks. */
  readonly GET: (request: Request) => Promise<Response>;
  /** Handles `POST` sends, responses, cancels, clears, compactions, and OAuth callbacks. */
  readonly POST: (request: Request) => Promise<Response>;
  /** Handles `DELETE` session end requests. */
  readonly DELETE: (request: Request) => Promise<Response>;
}

/** Next.js App Router verb map returned by {@link createUIMessageRoute}. */
export interface NextUIMessageRouteHandlers {
  /** Handles `GET` resumable stream reconnects (`useChat({ resume: true })`), returning `204` when idle. */
  readonly GET: (request: Request) => Promise<Response>;
  /** Handles `POST` user message submissions and tool-approval responses. */
  readonly POST: (request: Request) => Promise<Response>;
}

/** Next.js App Router verb map returned by {@link createQueueRoute}. */
export interface NextQueueRouteHandlers {
  /** Handles `POST` durable queue wake deliveries and cron sweeps. */
  readonly POST: (request: Request) => Promise<Response>;
}

/** Next.js App Router verb map returned by {@link createChannelRoute}. */
export interface NextChannelRouteHandlers {
  /** Handles `DELETE` channel routes. */
  readonly DELETE: (request: Request) => Promise<Response>;
  /** Handles `GET` channel webhook verification challenges and reads. */
  readonly GET: (request: Request) => Promise<Response>;
  /** Handles `HEAD` channel routes. */
  readonly HEAD: (request: Request) => Promise<Response>;
  /** Handles `OPTIONS` CORS preflight requests using the channel's configured CORS policy. */
  readonly OPTIONS: (request: Request) => Promise<Response>;
  /** Handles `PATCH` channel routes. */
  readonly PATCH: (request: Request) => Promise<Response>;
  /** Handles `POST` inbound channel webhooks and interactive payloads. */
  readonly POST: (request: Request) => Promise<Response>;
  /** Handles `PUT` channel routes. */
  readonly PUT: (request: Request) => Promise<Response>;
}

/**
 * Creates Next.js App Router `{ GET, POST, DELETE }` handlers wrapping `createFetchHandler()`
 * with automatic Next.js `after()` background scheduling.
 */
export function createRouteHandler(
  runtime: EveRuntime,
  options: FetchHandlerOptions,
): NextRouteHandlers {
  const handle = createFetchHandler(runtime, options);
  const run = async (request: Request): Promise<Response> => {
    const waitUntil = await resolveNextWaitUntil();
    return await handle(request, waitUntil === undefined ? undefined : { waitUntil });
  };
  return {
    DELETE: run,
    GET: run,
    POST: run,
  };
}

/**
 * Creates Next.js App Router `{ GET, POST }` handlers speaking the AI SDK UI Message Stream
 * v1 protocol (`@ai-sdk/react` `useChat`) with automatic Next.js `after()` background scheduling.
 *
 * Fail-closed by default: requires either `authorize(request)` with `canAccessSession`, or
 * explicit `public: true`.
 *
 * - Hydrate initial history on page refresh with `toUIMessages(await runtime.session(id).snapshot())`
 *   and pass the result to `useChat({ messages, resume: true })` (idle `GET` requests return `204`).
 * - Render `data-eve-interaction` parts to display pending `ask_question` prompts or OAuth sign-in
 *   links and submit answers via `POST` (`{ answers: [...] }`).
 * - `trigger: "regenerate-message"` is not supported on durable append-only sessions and returns `400`.
 */
export function createUIMessageRoute(
  runtime: EveRuntime,
  options: UIMessageHandlerOptions,
): NextUIMessageRouteHandlers {
  const handle = createUIMessageHandler(runtime, options);
  const run = async (request: Request): Promise<Response> => {
    const waitUntil = await resolveNextWaitUntil();
    return await handle(request, waitUntil === undefined ? undefined : { waitUntil });
  };
  return {
    GET: run,
    POST: run,
  };
}

/**
 * Creates Next.js App Router `{ POST }` handler wrapping `createQueueHandler()` with automatic
 * Next.js `after()` scheduling for durable queue deliveries and scheduled sweeps.
 *
 * When coexisting with `withWorkflow()` in the same Next.js app, mount this on a dedicated route
 * such as `app/api/agent/queue/route.ts`, pass `vercel({ queueRoute: "/api/agent/queue" })`,
 * and subscribe that route to the `__eve_wkf_workflow_*` Vercel Queues topic in `vercel.json`
 * so it never collides with Workflow's `app/.well-known/workflow/v1/flow/route.ts`.
 */
export function createQueueRoute(runtime: EveRuntime): NextQueueRouteHandlers {
  const handle = createQueueHandler(runtime);
  return {
    async POST(request: Request): Promise<Response> {
      const waitUntil = await resolveNextWaitUntil();
      const promise = handle(request);
      if (waitUntil !== undefined) {
        waitUntil(
          promise.then(
            () => undefined,
            () => undefined,
          ),
        );
      }
      return await promise;
    },
  };
}

/**
 * Creates Next.js App Router verb handlers (`DELETE`, `GET`, `HEAD`, `OPTIONS`, `PATCH`, `POST`,
 * `PUT`) wrapping `createChannelHandler()` with automatic Next.js `after()` background handoff and
 * channel CORS preflight support.
 */
export function createChannelRoute(
  runtime: EveRuntime,
  channel: ChannelHandlerInput,
  options?: ChannelHandlerOptions,
): NextChannelRouteHandlers {
  const handle = createChannelHandler(runtime, channel, options);
  const run = async (request: Request): Promise<Response> => {
    if (options?.waitUntil !== undefined) {
      return await handle(request);
    }
    const waitUntil = await resolveNextWaitUntil();
    return await handle(request, waitUntil === undefined ? undefined : { waitUntil });
  };
  return {
    DELETE: run,
    GET: run,
    HEAD: run,
    OPTIONS: run,
    PATCH: run,
    POST: run,
    PUT: run,
  };
}
