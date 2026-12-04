import { sessions } from "eve/server";
import type { ChannelFrom, ChannelResolveSession } from "eve/channels";
import type { AuthResult } from "eve/channels/auth";
import type { Answer } from "eve/events";
import type { Session } from "eve/sessions";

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

function opsOf(session: Session, auth: AuthResult | null, id = session.id): AhpSessionOps {
  return {
    id,
    async send(text, options) {
      await session.send(text, { auth, idempotencyKey: options.idempotencyKey });
    },
    async respond(answers: readonly Answer[]) {
      await session.respond(answers as never, { auth });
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

function readerOf(id: string, _auth: AuthResult | null): AhpSessionOps {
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

export function createRouteRuntime(args: RouteArgs, auth: AuthResult | null): AhpRuntime {
  return {
    async create(address, state, title) {
      const created = await args.from(address).create({
        auth,
        state: channelState(state),
        title,
      });
      return opsOf(args.attachSession(created.session.id), auth);
    },
    async resolve(address) {
      const session = await args.resolveSession(address);
      return session === undefined ? undefined : opsOf(session, auth);
    },
    attach(sessionId) {
      return opsOf(args.attachSession(sessionId), auth);
    },
  };
}

export function createReceiveRuntime(args: ReceiveArgs, auth: AuthResult | null): AhpRuntime {
  const runtime: AhpRuntime = {
    async create(address, state, title) {
      const created = await args.from(address).create({
        auth,
        state: channelState(state),
        title,
      });
      const session = await args.resolveSession(address);
      return session === undefined
        ? opsOf(created.session, auth)
        : opsOf(session, auth, created.session.id);
    },
    async resolve(address) {
      const session = await args.resolveSession(address);
      return session === undefined ? undefined : opsOf(session, auth);
    },
    attach: (id) => readerOf(id, auth),
  };
  return runtime;
}
