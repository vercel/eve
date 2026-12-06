import { sessions } from "eve/server";
import type { ChannelFrom, ChannelResolveSession } from "eve/channels";
import type { Answer } from "eve/events";
import type { Session } from "eve/sessions";

import { AhpRequestError } from "./host.ts";
import type { AhpChannelState, AhpRuntime, AhpSessionOps, AhpStreamOptions } from "./runtime.ts";

type RouteArgs = {
  readonly attachSession: (sessionId: string) => Session;
  readonly from: ChannelFrom<AhpChannelState>;
  readonly resolveSession: ChannelResolveSession;
};

type ReceiveArgs = {
  readonly from: ChannelFrom<AhpChannelState>;
  readonly resolveSession: ChannelResolveSession;
};

function channelState(state: Readonly<Record<string, unknown>>): AhpChannelState {
  return {
    ahpSession: typeof state.ahpSession === "string" ? state.ahpSession : "",
    ahpChat: typeof state.ahpChat === "string" ? state.ahpChat : "",
    title: typeof state.title === "string" ? state.title : "Session",
    ...(typeof state.parentCallId === "string" && { parentCallId: state.parentCallId }),
  };
}

function opsOf(session: Session, id = session.id): AhpSessionOps {
  return {
    id,
    async send(text, options) {
      await session.send(text, { auth: options.auth, idempotencyKey: options.idempotencyKey });
    },
    async respond(answers: readonly Answer[], options) {
      await session.respond(answers as never, { auth: options.auth });
    },
    async cancel() {
      await session.cancel();
    },
    async end() {
      await session.end();
    },
    stream(options?: AhpStreamOptions) {
      return session.stream(options);
    },
  };
}

function readerOf(id: string): AhpSessionOps {
  const reader = sessions.attach(id);
  return {
    id,
    async send() {
      throw new Error("AHP child chat sessions are read-only.");
    },
    async respond() {
      throw new Error("AHP child chat sessions are read-only.");
    },
    async cancel() {
      throw new Error("AHP child chat sessions are read-only.");
    },
    async end() {
      throw new Error("AHP child chat sessions are read-only.");
    },
    stream(options?: AhpStreamOptions) {
      return reader.stream(options);
    },
  };
}

export function createRouteRuntime(args: RouteArgs): AhpRuntime {
  return {
    async create(address, state, title, auth) {
      const created = await args.from(address).create({
        auth,
        state: channelState(state),
        title,
      });
      if (created.created === false) {
        throw new AhpRequestError(-32602, "Chat URI already exists");
      }
      return opsOf(args.attachSession(created.session.id));
    },
    async resolve(address) {
      const session = await args.resolveSession(address);
      return session === undefined ? undefined : opsOf(session);
    },
    attach(sessionId) {
      return opsOf(args.attachSession(sessionId));
    },
  };
}

export function createReceiveRuntime(args: ReceiveArgs): AhpRuntime {
  const runtime: AhpRuntime = {
    async create(address, state, title, auth) {
      const created = await args.from(address).create({
        auth,
        state: channelState(state),
        title,
      });
      if (created.created === false) {
        throw new AhpRequestError(-32602, "Chat URI already exists");
      }
      const session = await args.resolveSession(address);
      return session === undefined ? opsOf(created.session) : opsOf(session, created.session.id);
    },
    async resolve(address) {
      const session = await args.resolveSession(address);
      return session === undefined ? undefined : opsOf(session);
    },
    attach: readerOf,
  };
  return runtime;
}
