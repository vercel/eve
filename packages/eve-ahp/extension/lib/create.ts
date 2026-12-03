import { defineChannel, WS, type Channel } from "eve/channels";
import type { StateAction } from "@microsoft/agent-host-protocol";

import { createReceiveRuntime, createRouteRuntime } from "./adapter.ts";
import { AhpHost, AhpChatRecord, type AhpHostOptions } from "./host.ts";
import type { AhpChannelState } from "./runtime.ts";
import { channelAddress, chatUri } from "./uri.ts";

/** Configuration for the AHP channel: the identity advertised on `ahp-root://` and its route. */
export interface AhpChannelConfig {
  readonly provider?: string;
  readonly name?: string;
  readonly description?: string;
  readonly models?: readonly string[];
  readonly version?: string;
  readonly route?: string;
}

/** A proactive target for another channel: the AHP session and, optionally, one of its chats. */
export interface AhpReceiveTarget {
  readonly session: string;
  readonly chat?: string;
  readonly title?: string;
}

/** Channel metadata reported to tools and instrumentation for an AHP-created session. */
export interface AhpChannelMetadata extends Record<string, unknown> {
  readonly ahpSession: string | null;
  readonly ahpChat: string | null;
  readonly provider: string;
}

/** The AHP channel, which serves AHP over a native eve `WS()` route. */
export interface AhpChannel extends Channel<
  AhpChannelState,
  AhpReceiveTarget,
  AhpChannelMetadata
> {}

const DEFAULT_ROUTE = "/eve/v1/ahp";
const EMPTY_STATE: AhpChannelState = { ahpSession: "", ahpChat: "", title: "" };

export function hostOptions(config: AhpChannelConfig): AhpHostOptions {
  return {
    provider: config.provider ?? "eve",
    name: config.name ?? "eve",
    description: config.description ?? "An eve agent",
    models: config.models,
    version: config.version,
  };
}

function actionOf(value: unknown): StateAction {
  return value as StateAction;
}

export function createAhpChannelInternal(
  config: AhpChannelConfig,
  host: AhpHost,
): { channel: AhpChannel; host: AhpHost } {
  const route = normalizeRoute(config.route);
  const peers = new Map<string, ReturnType<AhpHost["connect"]>>();

  const channel = defineChannel<AhpChannelState, void, AhpReceiveTarget, AhpChannelMetadata>({
    state: { ...EMPTY_STATE },
    metadata(state): AhpChannelMetadata {
      return {
        ahpSession: state.ahpSession.length > 0 ? state.ahpSession : null,
        ahpChat: state.ahpChat.length > 0 ? state.ahpChat : null,
        provider: host.provider,
      };
    },
    async receive({ message, target, idempotencyKey }, { from, resolveSession }) {
      const runtime = createReceiveRuntime({ from, resolveSession });
      const sessionRecord = host.ensureSession({ id: target.session, title: target.title });
      const chatId = target.chat ?? target.session;
      let chat = sessionRecord.chats.get(chatId);
      const address = channelAddress(target.session, chatId);
      if (chat === undefined) {
        const existing = await runtime.resolve(address);
        const ops =
          existing ??
          (await runtime.create(
            address,
            {
              ahpSession: sessionRecord.uri,
              ahpChat: chatUri(chatId),
              title: target.title ?? "Session",
            },
            target.title ?? "Session",
          ));
        chat = new AhpChatRecord(sessionRecord, {
          id: chatId,
          title: target.title ?? "Session",
          uri: chatUri(chatId),
          ops,
          attach: (sessionId) => runtime.attach(sessionId),
        });
        sessionRecord.chats.set(chatId, chat);
        void chat.start();
        host.broadcastAction(
          sessionRecord.uri,
          actionOf({ type: "session/chatAdded", summary: chat.summary() }),
        );
        host.summaryChanged(sessionRecord);
      }
      return await from(address).send(textOf(message), {
        auth: null,
        ...(idempotencyKey !== undefined && { idempotencyKey }),
      });
    },
    routes: [
      WS<AhpChannelState>(route, (_request, args) => {
        const runtime = createRouteRuntime(args as never);
        return {
          open(peer) {
            peers.set(peer.id, host.connect({ send: (data) => peer.send(data) }, runtime));
          },
          message(peer, incoming) {
            peers.get(peer.id)?.receive(incoming.text());
          },
          close(peer) {
            peers.get(peer.id)?.close();
            peers.delete(peer.id);
          },
          error(peer) {
            peers.get(peer.id)?.close();
            peers.delete(peer.id);
          },
        };
      }),
    ],
  });

  return { channel, host };
}

export function normalizeRoute(route: string | undefined): string {
  const value = (route ?? DEFAULT_ROUTE).trim();
  if (!value.startsWith("/") || value.endsWith("/") || value.includes("?") || value.includes("#")) {
    throw new Error(
      'route must be an absolute path without a trailing slash or query string, such as "/eve/v1/ahp"',
    );
  }
  return value;
}

function textOf(
  message: string | readonly { readonly type: string; readonly text?: string }[],
): string {
  if (typeof message === "string") return message;
  return message
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n");
}
