import {
  createChannelHandler,
  type ChannelHandlerInput,
  type ChannelHandlerOptions,
} from "#hosts/runtime/channel-route.js";
import { createFetchHandler, type FetchHandlerOptions } from "#hosts/runtime/fetch-handler.js";
import { createQueueHandler } from "#hosts/runtime/queue-handler.js";
import {
  createUIMessageHandler,
  toUIMessageStreamResponse,
  toUIMessages,
  type UIMessageHandlerOptions,
} from "#hosts/runtime/ui-message-stream.js";
import type { EveRuntime } from "#hosts/runtime/types.js";

export { toUIMessageStreamResponse, toUIMessages };
export type {
  ChannelHandlerInput as ChannelRouteInput,
  ChannelHandlerOptions as ChannelRouteOptions,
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

export interface NextRouteHandlers {
  readonly GET: (request: Request) => Promise<Response>;
  readonly POST: (request: Request) => Promise<Response>;
  readonly DELETE: (request: Request) => Promise<Response>;
}

export interface NextUIMessageRouteHandlers {
  readonly GET: (request: Request) => Promise<Response>;
  readonly POST: (request: Request) => Promise<Response>;
}

export interface NextQueueRouteHandlers {
  readonly POST: (request: Request) => Promise<Response>;
}

export interface NextChannelRouteHandlers {
  readonly DELETE: (request: Request) => Promise<Response>;
  readonly GET: (request: Request) => Promise<Response>;
  readonly HEAD: (request: Request) => Promise<Response>;
  readonly OPTIONS: (request: Request) => Promise<Response>;
  readonly PATCH: (request: Request) => Promise<Response>;
  readonly POST: (request: Request) => Promise<Response>;
  readonly PUT: (request: Request) => Promise<Response>;
}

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
